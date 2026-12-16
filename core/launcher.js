// Agent launchers scodex-cli, sclaude-cli and sgrok-cli: one AIMoS profile key file
// (~/.PROFILE.key), the agent CLI, its permission flags and the terminal record in
// ~/.sagent/screens/<screen name>.json (under SAGENT_ACP_ROOT for ACP sessions).
// Pure Node.js for Linux and macOS: no /proc, no shell, no Python.
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {
  accessSync, constants, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import {homedir} from "node:os";
import {basename, delimiter, dirname, join} from "node:path";
import {isatty} from "node:tty";

const NAME = /^[A-Za-z0-9._-]+$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
// The same sequence `sagent --network` passes to Codex.
const WORKSPACE_NETWORK_ARGS = ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"];
// A launcher passes its own Screen window to the agent. A launcher run by that agent's
// tools sees its own window here and does not take over the terminal record.
const WINDOW_MARKER = "SAGENT_SCREEN_WINDOW";

class LaunchError extends Error {
  constructor(message, code = 1) { super(message); this.code = code; }
}

const HARNESSES = {
  codex: {cli: "codex", keys: ["BASE_URL", "KEY", "ROOT"], usage: "CODEX_ARGS"},
  claude: {cli: "claude", keys: ["BASE_URL", "KEY", "ROOT"], usage: "CLAUDE_ARGS"},
  grok: {cli: "grok", keys: ["BASE_URL", "KEY", "MODEL", "ROOT"], usage: "GROK_ARGS"},
};

// KEY=VALUE lines; blank lines and # comments are skipped; ROOT may be replaced by AIMOS_WORKDIR.
export function readProfile(home, profile, harness, env) {
  const file = join(home, "." + profile + ".key");
  const tag = profile + "-cli";
  let text;
  try { text = readFileSync(file, "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") throw new LaunchError(`${tag}: config file not found: ${file}`);
    throw new LaunchError(`${tag}: config file is not readable: ${file}`);
  }
  const allowed = HARNESSES[harness].keys;
  const values = {};
  text.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\r$/, "");
    if (!line || line.startsWith("#")) return;
    if (!line.includes("=")) throw new LaunchError(`${tag}: invalid config line ${file}:${index + 1}`);
    const name = line.slice(0, line.indexOf("="));
    if (!allowed.includes(name)) throw new LaunchError(`${tag}: unknown parameter '${name}' in ${file}:${index + 1}`);
    if (name in values) throw new LaunchError(`${tag}: duplicate ${name} in ${file}`);
    values[name] = line.slice(line.indexOf("=") + 1);
  });
  for (const name of allowed) {
    if (values[name]) continue;
    if (name === "ROOT" && env.AIMOS_WORKDIR) continue;
    throw new LaunchError(`${tag}: ${name} is required in ${file}` + (name === "ROOT" ? " unless AIMOS_WORKDIR is set" : ""));
  }
  const root = env.AIMOS_WORKDIR || values.ROOT;
  if (!isDirectory(root)) throw new LaunchError(`${tag}: ROOT is not a directory: ${root}`);
  for (const name of ["BASE_URL", "MODEL"])
    if (/["\\]/.test(values[name] ?? "")) throw new LaunchError(`${tag}: ${name} contains unsupported characters in ${file}`);
  return {baseUrl: values.BASE_URL, key: values.KEY, model: values.MODEL, root};
}

function isDirectory(path) {
  try { return statSync(path).isDirectory(); } catch { return false; }
}

function executable(path) {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}

// `command -v NAME` for the PATH of this process.
export function onPath(name, path = "") {
  for (const dir of path.split(delimiter)) if (dir && executable(join(dir, name))) return join(dir, name);
}

function versionKey(name) {
  return name.replace(/^v/, "").split(".").map(Number);
}

function newestNvmBin(home, name) {
  let versions;
  try { versions = readdirSync(join(home, ".nvm/versions/node")); } catch { return; }
  versions.sort((a, b) => {
    const [x, y] = [versionKey(a), versionKey(b)];
    for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (y[i] ?? 0) - (x[i] ?? 0);
    return 0;
  });
  for (const version of versions) {
    const dir = join(home, ".nvm/versions/node", version, "bin");
    if (executable(join(dir, name))) return dir;
  }
}

// ACP sessions and their --check take the agent CLI from PATH. Terminals outside ACP keep
// what each launcher did before: ~/bin/codex, claude from PATH, grok from PATH or NVM.
export function findCli(harness, home, env) {
  const name = HARNESSES[harness].cli;
  const acp = Boolean(env.SAGENT_ACP_ROOT);
  if (harness === "codex" && !acp && process.platform === "linux") {
    const path = join(home, "bin/codex");
    if (!executable(path)) throw new LaunchError(`${harness}-cli: codex executable not found: ${path}`);
    return {path};
  }
  let path = onPath(name, env.PATH);
  let pathEnv;
  if (!path && harness === "grok" && !acp) {
    // NVM CLIs start through `#!/usr/bin/env node`, so the directory joins PATH.
    const dir = newestNvmBin(home, name);
    if (dir) { path = join(dir, name); pathEnv = dir + delimiter + (env.PATH ?? ""); }
  }
  if (!path) throw new LaunchError(`${harness}-cli: ${name} executable not found` + (acp ? " in PATH" : ""));
  return {path, pathEnv};
}

// The Screen window this launcher owns, or nothing for a launcher run by an agent's tools.
export function screenWindow(env, tty = isatty(0) && isatty(1)) {
  const sty = env.STY ?? "", window = env.WINDOW ?? "";
  if (!tty || !/^\d+$/.test(window) || !/^\d+\.[\w.-]+$/.test(sty)) return;
  if (env[WINDOW_MARKER] === sty + "#" + window) return;
  const name = sty.slice(sty.indexOf(".") + 1);
  const owner = env.BB_SCREEN_OWNER ?? "";
  return {sty, window, name, pid: Number(sty.slice(0, sty.indexOf("."))),
    ownerThreadId: owner.startsWith(name + "/") && owner.length > name.length + 1 ? owner.slice(name.length + 1) : null};
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === "EPERM"; }
}

function writeAtomic(path, record) {
  const staging = join(dirname(path), "." + basename(path) + "." + randomUUID() + ".tmp");
  writeFileSync(staging, JSON.stringify(record, null, 2) + "\n", {mode: 0o600, flag: "wx"});
  try { renameSync(staging, path); }
  catch (error) { try { unlinkSync(staging); } catch {} throw error; }
}

function readRecord(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return undefined; }
}

// Replace the record unless another live launcher of this screen still owns it.
// Records of older launchers without launcher_pid belong to a live screen only by its PID.
export function writeRecord(directory, record) {
  mkdirSync(directory, {recursive: true, mode: 0o700});
  const path = join(directory, record.screen_name + ".json");
  const current = readRecord(path);
  if (current && current.screen_pid === record.screen_pid && current.launcher_pid !== record.launcher_pid &&
      (current.launcher_pid ? alive(current.launcher_pid) : current.harness === "codex" && alive(current.screen_pid)))
    return false;
  const {screen_name: _, ...stored} = record;
  writeAtomic(path, stored);
  return true;
}

// `sagent rename` moves the record to the new screen name: find it by this launch.
export function removeRecord(directory, launcherPid, screenPid, screenName) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let files;
    try { files = readdirSync(directory).filter(f => f.endsWith(".json")); } catch { return; }
    files.sort((a, b) => (b === screenName + ".json") - (a === screenName + ".json"));
    for (const file of files) {
      const record = readRecord(join(directory, file));
      if (record?.launcher_pid !== launcherPid || record.screen_pid !== screenPid) continue;
      try { unlinkSync(join(directory, file)); return; }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
}

// Python urllib.parse.quote(path, safe=""): Grok names its session folders this way.
function quotePath(path) {
  return encodeURIComponent(path).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

function optionValue(args, flags) {
  let found;
  for (let i = 0; i + 1 < args.length; i++) if (flags.includes(args[i]) && UUID.test(args[i + 1])) found = args[i + 1];
  return found;
}

// --model/-m as `sagent resume` restores it.
function modelArgs(args) {
  let model = [];
  for (let i = 0; i + 1 < args.length; i++) if (args[i] === "--model" || args[i] === "-m") model = ["--model", args[i + 1]];
  return model;
}

function workspaceNetwork(args) {
  const options = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
  return options.some((_, i) => WORKSPACE_NETWORK_ARGS.every((arg, j) => options[i + j] === arg));
}

const CLAUDE_SETTINGS = `{
  "env": {
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1"
  },
  "hasCompletedOnboarding": true,
  "preferredNotifChannel": "terminal_bell"
}
`;

// The full launch plan: command, arguments, environment and terminal record fields.
export function plan(harness, profile, args, env, home = homedir()) {
  const config = readProfile(home, profile, harness, env);
  const cli = findCli(harness, home, env);
  const acp = Boolean(env.SAGENT_ACP_ROOT);
  const child = {...env};
  if (cli.pathEnv) child.PATH = cli.pathEnv;
  // `sagent restart` sets it for a BB terminal after `sagent rename`; tools must not inherit it.
  const fullAccessRequested = env.SCREEN_FULL_ACCESS === "1";
  delete child.SCREEN_FULL_ACCESS;
  const screen = screenWindow(env);
  const record = {harness, profile, cwd: config.root, model_args: modelArgs(args)};
  let command;
  let fullAccess = false;
  let register = Boolean(screen);
  let cwd = config.root;
  if (harness === "codex") {
    child.AIMOS_KEY = config.key;
    const provider = [
      "-c", "model_provider=aimos",
      "-c", 'model_providers.aimos.name="AIMoS"',
      "-c", `model_providers.aimos.base_url="${config.baseUrl}"`,
      "-c", 'model_providers.aimos.wire_api="responses"',
      "-c", "model_providers.aimos.supports_websockets=false",
      "-c", "model_providers.aimos.requires_openai_auth=false",
      "-c", 'model_providers.aimos.env_key="AIMOS_KEY"',
    ];
    const configDir = env.CODEX_HOME || join(home, ".codex");
    record.config_dir = configDir;
    record.sessions_root = join(configDir, "sessions");
    if (args[0] === "app-server") {
      // BB's native provider speaks JSON-RPC to app-server over stdio, from the caller's directory.
      return {command: [cli.path, ...provider, ...args], env: child, cwd: undefined, register: false};
    }
    const permissions = [];
    if (/^\d+\.bb-codex-[0-9a-fA-F-]{36}$/.test(env.STY ?? "") || fullAccessRequested) {
      permissions.push("--dangerously-bypass-approvals-and-sandbox");
      fullAccess = true;
    } else if (profile === "scodex" && !acp) permissions.push("--ask-for-approval", "never");
    command = [cli.path, ...permissions, "--no-alt-screen", "-c", "check_for_update_on_startup=false", ...provider,
      "-c", "tui.notifications=true", "-c", 'tui.notification_method="bel"', "-c", 'tui.notification_condition="always"',
      "-c", 'tui.terminal_title=["status"]', ...args];
    record.workspace_network = workspaceNetwork(args);
  } else if (harness === "claude") {
    // History is shared with plain `claude` through the default config directory; the
    // key and address come from the environment, these settings from a separate file.
    const configDir = env.CLAUDE_CONFIG_DIR || join(home, ".claude");
    Object.assign(child, {ANTHROPIC_BASE_URL: config.baseUrl, ANTHROPIC_AUTH_TOKEN: config.key,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CONFIG_DIR: configDir});
    delete child.ANTHROPIC_API_KEY;
    const resumed = args.some(a => ["--resume", "-r", "--continue", "-c", "--session-id"].includes(a));
    let session = resumed ? "" : randomUUID();
    const sessionArgs = session ? ["--session-id", session] : [];
    if (!args.includes("--fork-session")) session = optionValue(args, ["--resume", "-r"]) ?? session;
    const permissions = acp ? [] : ["--dangerously-skip-permissions"];
    fullAccess = !acp;
    const nameArgs = env.STY ? ["--name", env.STY.slice(env.STY.indexOf(".") + 1)] : [];
    const settings = join(configDir, "aimos-settings.json");
    command = [cli.path, ...permissions, "--settings", settings, ...sessionArgs, ...args, ...nameArgs];
    Object.assign(record, {config_dir: configDir, session_id: session,
      transcript: session ? join(configDir, "projects", config.root.replace(/[^A-Za-z0-9]/g, "-"), session + ".jsonl") : "",
      workspace_network: false});
    return {command, env: child, cwd, register, record, fullAccess, screen,
      prepare: () => { mkdirSync(configDir, {recursive: true}); writeFileSync(settings, CLAUDE_SETTINGS); }};
  } else {
    // grok >= 1.0 drops [model.*] tables from GROK_CONFIG_PATH overlays: endpoint and key go via environment.
    Object.assign(child, {XAI_API_KEY: config.key, GROK_XAI_API_BASE_URL: config.baseUrl,
      GROK_MODELS_BASE_URL: config.baseUrl, GROK_DEFAULT_MODEL: config.model});
    if (!screen) return {command: [cli.path, "--model", config.model, ...args], env: child, cwd, register: false};
    let session = "";
    const sessionArgs = [];
    if (args.some(a => ["--resume", "-r", "--continue", "-c", "--session-id", "-s"].includes(a))) {
      if (!args.includes("--fork-session")) session = optionValue(args, ["--resume", "-r", "--session-id", "-s"]) ?? "";
    } else {
      session = randomUUID();
      sessionArgs.push("--session-id", session);
    }
    if (/^\d+\.bb-grok-[0-9a-fA-F-]{36}$/.test(env.STY ?? "") || fullAccessRequested) {
      sessionArgs.push("--always-approve");
      fullAccess = true;
    }
    const configDir = env.GROK_HOME || join(home, ".grok");
    command = [cli.path, "--model", config.model, ...sessionArgs, ...args];
    Object.assign(record, {config_dir: configDir, session_id: session,
      transcript: session ? join(configDir, "sessions", quotePath(config.root), session, "updates.jsonl") : "",
      workspace_network: false});
  }
  return {command, env: child, cwd, register, record, fullAccess, screen};
}

// Run the agent in the foreground of this terminal and mirror its exit. The record is written
// before the agent starts and then completed with its PID; a record that cannot be written
// stops the launch, and one that cannot be removed fails the exit status.
function run(launch, directory) {
  const tag = "s" + launch.record?.harness + "-cli";
  const env = {...launch.env};
  const {screen} = launch;
  if (screen) env[WINDOW_MARKER] = screen.sty + "#" + screen.window;
  const record = launch.register && {...launch.record, screen_name: screen.name, screen_pid: screen.pid,
    window: screen.window, owner_thread_id: screen.ownerThreadId, launcher_pid: process.pid, agent_pid: null,
    full_access: launch.fullAccess, started_at: new Date().toISOString().replace(/\.\d+Z$/, "Z")};
  let owned = false;
  if (record) {
    try { owned = writeRecord(directory, record); }
    catch (error) { throw new LaunchError(`${tag}: terminal record not written: ${error.message}`); }
  }
  launch.prepare?.();
  const child = spawn(launch.command[0], launch.command.slice(1), {stdio: "inherit", env, cwd: launch.cwd});
  // The terminal sends keyboard signals to the whole foreground group; the agent handles them.
  for (const signal of ["SIGINT", "SIGQUIT"]) process.on(signal, () => {});
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, () => { try { child.kill(signal); } catch {} });
  let failed = false;
  child.once("spawn", () => {
    if (!owned) return;
    try { writeRecord(directory, {...record, agent_pid: child.pid}); }
    catch (error) {
      process.stderr.write(`${tag}: terminal record not written: ${error.message}\n`);
      failed = true;
      child.kill("SIGTERM");
    }
  });
  child.once("error", error => {
    process.stderr.write(`${basename(launch.command[0])}: ${error.message}\n`);
    if (owned) removeRecord(directory, process.pid, screen.pid, screen.name);
    process.exit(error.code === "ENOENT" ? 127 : 126);
  });
  child.once("exit", (code, signal) => {
    if (owned) {
      try { removeRecord(directory, process.pid, screen.pid, screen.name); }
      catch (error) {
        process.stderr.write(`${tag}: terminal record not removed: ${error.message}\n`);
        failed = true;
      }
    }
    if (failed) process.exit(1);
    if (signal) {
      for (const name of ["SIGINT", "SIGQUIT", "SIGTERM", "SIGHUP"]) process.removeAllListeners(name);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}

// Entry point of bin/s<harness>-cli: [--check] PROFILE [AGENT_ARGS...].
export function main(harness, argv, env = process.env) {
  const tag = "s" + harness + "-cli";
  try {
    const check = argv[0] === "--check";
    const args = check ? argv.slice(1) : argv;
    if (!args.length) throw new LaunchError(`Usage: ${tag} [--check] <PROFILE> [<${HARNESSES[harness].usage}>...]`, 2);
    const [profile, ...rest] = args;
    if (!NAME.test(profile)) throw new LaunchError(`${tag}: PROFILE may contain only letters, digits, dot, underscore, and hyphen`, 2);
    // The profile family selects the harness, as in sagent and core/harness.js.
    if (!profile.startsWith("s" + harness)) throw new LaunchError(`${tag}: PROFILE must start with s${harness}`, 2);
    const launch = plan(harness, profile, rest, env);
    if (check) return;
    run(launch, join(env.SAGENT_ACP_ROOT || join(homedir(), ".sagent"), "screens"));
  } catch (error) {
    if (!(error instanceof LaunchError)) throw error;
    process.stderr.write(error.message + "\n");
    process.exitCode = error.code;
  }
}
