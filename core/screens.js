import {claudeTranscriptState, claudeForm, claudeFormRows} from "./claude-question.js";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { openSync, readSync, closeSync, statSync, globSync, existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { chmod, mkdtemp, open, readFile, rename, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { checkScreen, macClient, macDescriptors, macLock, macLockBusy } from "./darwin.js";
import { codexRuntime, listCodexModels, readGoals } from "./goals.js";
import { parseModeCommand, planningMode, transcriptModel, lastTurnMode, latestQuestionCall, latestQuestionId, modeChangeNotice } from "./modes.js";
import { boundary, records } from "./history.js";
import { isTerminalSlashCommand, questionView, windowLines } from "./question.js";
import { approvalPrompt, screenState } from "./screen-state.js";
import { registrationBeforeInput } from "./registration.js";
import { bbScreenName, claudeModels, claudeModelReceipt, claudeSwitchConfirmation, codexFooterModel, externalReady, grokWorkspaceTrust, harnesses, harnessOf, screenNameFromTitle } from "./harness.js";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

const exec = promisify(execFile);
const mac = process.platform === "darwin";
if (!mac && process.platform !== "linux") throw new Error("Unsupported platform: " + process.platform);
// Launchers record their terminals here; `sagent stop` saves sessions next to it.
const acpRoot = process.env.SAGENT_ACP_ROOT;
const registry = join(acpRoot ?? join(homedir(), ".sagent"), "screens");
const savedSessions = join(homedir(), ".sagent", "resume");
const uuid = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const lockName = new RegExp("^(" + uuid + ")\\.lock$");

// GNU Screen checks every possible fd at startup. Bound only short-lived
// clients connecting to an existing server; a newly launched session must
// retain its original limit for Codex and tools.
function screenClient(args, options) {
  if (mac) return exec("screen", args, options);
  const limits = readFileSync("/proc/self/limits", "utf8");
  const [, soft] = /^Max open files\s+(\S+)/m.exec(limits);
  if (Number(soft) <= 1024) return exec("screen", args, options);
  return exec("prlimit", ["--nofile=1024:", "--", "screen", ...args], options);
}

class CommandTimeout extends Error {}
class ScreenQueryBusy extends Error {}

export async function command(name, args, {operation = name, timeout = 8000, ...options} = {}) {
  if (mac && name === "screen") checkScreen();
  try {
    const request = name === "screen" && args[0] === "-S" && (args.includes("-X") || args.includes("-Q"))
      ? screenClient(args, {timeout, ...options}) : exec(name, args, {timeout, ...options});
    return (await request).stdout;
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error.killed && error.code === null && error.signal)
      throw new CommandTimeout(operation + " timed out after " + timeout + " ms (" + error.signal + ")");
    // GNU Screen reports a vanished target on stdout, including for hardcopy.
    if (name === "screen" && args[0] === "-S" && error.code === 1 &&
        error.stdout?.trim() === "No screen session found.")
      throw new ScreenExited("The scodex terminal has exited");
    if (name === "screen" && args[0] === "-S" && args.includes("-Q") && error.code === 1 &&
        error.stdout?.startsWith("There is already a screen running on " + args[1] + "-query"))
      throw new ScreenQueryBusy(operation + " failed: Screen query reply socket is busy");
    // execFile errors include all arguments, which may contain prompt text.
    throw new Error(operation + " failed: " + (error.stderr?.trim() || (error.code ?? error.signal ?? "unknown exit status")));
  }
}

function screenRecord(name) {
  try {
    return JSON.parse(readFileSync(join(registry, name + ".json"), "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

// `sagent rename` renames the screen and moves its record; the screen PID stays.
// Bindings made before a rename follow the PID to the current name.
function currentName(id) {
  const match = /^(\d+)\.([\w.-]+)$/.exec(id);
  if (!match) return;
  const pid = Number(match[1]);
  if (screenRecord(match[2])?.screen_pid === pid) return match[2];
  let files;
  try { files = readdirSync(registry); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const name = file.slice(0, -5);
    if (screenRecord(name)?.screen_pid === pid) return name;
  }
}

// A renamed terminal that was then restarted has a new PID and name. Find the
// live terminal that holds the bound conversation; remember it for later polls.
const relocatedScreens = new Map();
function relocatedName(binding) {
  const cached = relocatedScreens.get(binding.id);
  if (cached && registered(cached)) return cached.slice(cached.indexOf(".") + 1);
  let files;
  try { files = readdirSync(registry); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const name = file.slice(0, -5), record = screenRecord(name);
    const id = record && record.screen_pid + "." + name;
    if (!id || !registered(id)) continue;
    let live;
    try { live = resolveScreen(id, binding.session); }
    catch (error) {
      // An unrelated launcher can exit or replace its process during lookup.
      if (error instanceof ScreenIdentityPending || error instanceof ScreenSessionChanged ||
          error.code === "ESRCH" || error.code === "ENOENT" ||
          (error.code === "EACCES" && error.path?.startsWith("/proc/"))) continue;
      throw error;
    }
    if (live.session === binding.session && !live.shared) {
      relocatedScreens.set(binding.id, id);
      return name;
    }
  }
}

function registered(id) {
  const match = /^(\d+)\.([\w.-]+)$/.exec(id);
  if (!match) return;
  const record = screenRecord(match[2]);
  if (record?.screen_pid === Number(match[1]) && harnessOf(record)) return record;
}

async function screenSnapshot(signal) {
  if (mac) checkScreen();
  let output;
  try {
    output = (await screenClient(["-ls"], {timeout: 5000, signal, env: {...process.env, LC_ALL: "C"}})).stdout;
  } catch (error) {
    if (error.code === 1 && /^No Sockets found in .+\.\s*$/.test(error.stdout.trim()))
      return {ids: [], liveScreenIds: []};
    throw error;
  }
  const screens = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+\.[\w.-]+)\s+.*\((?:Attached|Detached|Multi, attached|Multi, detached)\)/i.exec(line);
    if (!match) continue;
    screens.push(match[1]);
  }
  // Unknown socket states still indicate presence. Only a complete listing
  // may be used as evidence that a previously imported terminal is gone.
  const rows = Array.from(output.matchAll(/^\s*(\d+\.[^\t\r\n]+?)\t/gm), m => m[1]);
  const total = /^(\d+) Sockets? in .+\.\s*$/m.exec(output);
  return {ids: screens, liveScreenIds: total && Number(total[1]) === rows.length ? rows : undefined};
}

async function screenIds(signal) {
  return (await screenSnapshot(signal)).ids;
}

function registeredScreens(ids) {
  const screens = [];
  for (const id of ids) {
    const record = registered(id);
    if (record) screens.push({id, name: id.slice(id.indexOf(".") + 1), cwd: record.cwd, harness: record.harness});
  }
  return screens.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listScreens(signal) {
  return registeredScreens(await screenIds(signal));
}

// Only descend as far as the first CLI. Tools launched by Codex can themselves run Codex.
function clientsFor(record, id, name) {
  if (mac) {
    const client = macClient(record, name);
    return client ? [client] : [];
  }
  const clients = [];
  findClients(record.screen_pid, id, clients, name, record);
  return clients;
}

function findClients(pid, id, clients, name, record, launched = false) {
  const root = "/proc/" + pid;
  try {
    if (readFileSync(join(root, "comm"), "utf8").trim() === name) {
      const env = readFileSync(join(root, "environ"), "utf8").split("\0");
      const window = env.find(v => /^WINDOW=\d+$/.test(v));
      // STY keeps the launch name after `sagent rename`; the screen PID identifies the terminal.
      const sty = env.find(v => v.startsWith("STY=" + id.split(".")[0] + "."));
      if (window && sty && (record.agent_pid === undefined || (launched && window.slice(7) === String(record.window)))) {
        // Include the random screen name so a nested scodex cannot inherit ownership.
        const prefix = "BB_SCREEN_OWNER=" + sty.slice(sty.indexOf(".") + 1) + "/";
        const ownerThreadId = env.find(value => value.startsWith(prefix))?.slice(prefix.length);
        clients.push({pid, window: window.slice(7), ownerThreadId});
      }
      return;
    }
    // Screen launches each window from its main thread.
    const children = readFileSync(join(root, "task", String(pid), "children"), "utf8").trim();
    for (const child of children.split(/\s+/).filter(Boolean)) {
      const registeredChild = Number(pid) === record.launcher_pid && Number(child) === record.agent_pid;
      findClients(child, id, clients, name, record, launched || registeredChild);
    }
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
  }
}

// Codex keeps child-agent writer locks in the same terminal process. Discovery
// uses the rollout header to distinguish the primary CLI session from a child.
function cliRollout(path, session) {
  const fd = openSync(path, "r");
  try {
    const chunks = [];
    const block = Buffer.alloc(16384);
    let length;
    while ((length = readSync(fd, block)) > 0) {
      const data = block.subarray(0, length);
      const end = data.indexOf(10);
      if (end >= 0) {
        chunks.push(data.subarray(0, end));
        const header = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        return header.type === "session_meta" && header.payload.id === session && header.payload.source === "cli" && header.payload;
      }
      chunks.push(Buffer.from(data));
    }
    return false;
  } finally { closeSync(fd); }
}

function isWriterLockPath(path) {
  return basename(dirname(path)) === "thread-writer-locks" && lockName.test(basename(path));
}

// Codex can inherit an open lock file before acquiring its own writer lock.
// Linux fdinfo identifies the process that actually holds the exclusive flock.
function holdsWriterLock(pid, fd) {
  const info = readFileSync(join("/proc", String(pid), "fdinfo", basename(fd)), "utf8");
  return new RegExp("^lock:\\s*\\d+: FLOCK\\s+ADVISORY\\s+WRITE\\s+" + pid + "\\s", "m").test(info);
}

function clientDescriptors(client) {
  const dir = "/proc/" + client.pid + "/fd";
  const descriptors = new Map();
  for (const fd of readdirSync(dir)) {
    const link = join(dir, fd);
    try {
      const path = readlinkSync(link);
      if (!isWriterLockPath(path) || holdsWriterLock(client.pid, link)) descriptors.set(path, link);
    } catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
  }
  return descriptors;
}

class ScreenIdentityPending extends Error {}
class ScreenSessionChanged extends Error {}
class ScreenFocusUnavailable extends Error {}

// Claude and Grok launchers record a fixed conversation UUID and its log path.
function resolveExternal(id, record, boundSession) {
  const harness = harnesses[record.harness];
  const clients = clientsFor(record, id, harness.process);
  if (!clients.length) throw new ScreenIdentityPending("No live " + harness.name + " process in " + id);
  if (clients.length !== 1) throw new ScreenIdentityPending("Expected one live " + harness.name + " terminal in " + id);
  const session = record.session_id;
  if (!new RegExp("^" + uuid + "$").test(session ?? ""))
    throw new ScreenIdentityPending(harness.name + " has not registered its conversation in " + id);
  if (boundSession && boundSession !== session) throw new ScreenSessionChanged("The " + harness.name + " conversation in this screen has changed");
  const transcript = record.transcript && existsSync(record.transcript) ? record.transcript : undefined;
  return {...clients[0], id, session, transcript, shared: false, harness: record.harness};
}

export function resolveScreen(id, boundSession) {
  const record = registered(id);
  if (!record) throw new ScreenIdentityPending("The selected screen is not registered: " + id);
  if (record.harness !== "codex") return resolveExternal(id, record, boundSession);
  const clients = clientsFor(record, id, "codex");
  if (!clients.length) throw new ScreenIdentityPending("No live Codex process in " + id);
  if (clients.length !== 1) throw new ScreenIdentityPending("Expected one live scodex terminal in " + id);
  const {files, ...client} = clients[0];
  const descriptors = mac ? macDescriptors(files, isWriterLockPath) : clientDescriptors(client);
  const paths = [...descriptors.keys()];
  const locks = paths.filter(isWriterLockPath);
  const sessions = locks.map(path => basename(path, ".lock"));
  if (new Set(sessions).size !== locks.length) throw new Error("Ambiguous Codex writer paths in " + id);
  const transcripts = new Map(sessions.map(session => {
    const matches = paths.filter(p => basename(p).startsWith("rollout-") && p.endsWith("-" + session + ".jsonl"));
    if (matches.length > 1) throw new Error("Ambiguous Codex transcripts in " + id);
    return [session, matches[0]];
  }));
  if (!sessions.length) throw new ScreenIdentityPending("Codex has no open conversation writer lock in " + id);
  if (boundSession && !sessions.includes(boundSession)) throw new ScreenSessionChanged("The Codex conversation in this screen has changed");
  let candidates = boundSession ? [boundSession] : sessions;
  if (!boundSession && sessions.length > 1)
    candidates = sessions.filter(session => transcripts.get(session) && cliRollout(transcripts.get(session), session));
  if (!candidates.length) throw new ScreenIdentityPending("Cannot identify the primary Codex conversation in " + id);
  if (candidates.length > 1) throw new Error("Multiple primary Codex conversations in " + id);
  const session = candidates[0];
  const writerLock = locks.find(path => basename(path, ".lock") === session);
  return {...client, writerLock, writerFd: descriptors.get(writerLock), id, session,
    transcript: transcripts.get(session), shared: sessions.length > 1, harness: "codex"};
}

// The launcher registers its screen before Codex opens a conversation.
// Recheck starting screens concurrently so they share one startup window.
export async function discoverScreenBindings(signal, selection, pageSize) {
  const {ids, liveScreenIds} = await screenSnapshot(signal);
  const targets = selection && new Set(Array.isArray(selection) ? selection : [selection]);
  const registered = registeredScreens(targets ? ids.filter(id => targets.has(id)) : ids);
  const screens = registered.slice(0, pageSize);
  const remainingIds = registered.slice(screens.length).map(screen => screen.id);
  const results = await Promise.allSettled(screens.map(async ({id}) => {
    const deadline = Date.now() + 2000;
    for (;;) {
      signal?.throwIfAborted();
      try { return resolveScreen(id); }
      catch (error) {
        if (!(error instanceof ScreenIdentityPending) || Date.now() >= deadline) throw error;
        await delay(200, undefined, {signal});
      }
    }
  }));
  signal?.throwIfAborted();
  const bindings = [], errors = [];
  results.forEach((result, i) => {
    if (result.status === "fulfilled") bindings.push({screen: screens[i], binding: result.value});
    else errors.push(screens[i].id + ": " + result.reason.message);
  });
  return {bindings, errors, liveScreenIds, remainingIds};
}

export class ScreenExited extends Error {}

// Raised only before dispatching user input. BB can safely retarget this steer.
export class ScreenTurnEnded extends Error {
  constructor() { super("The Codex turn has ended or changed"); }
}

// GNU Screen 4.x allocates its reply socket from the target session name.
// BB's inventory worker and provider bridges run in separate processes.
async function queryScreen(args, {operation = "screen " + args[args.indexOf("-Q") + 1], timeout = 8000, signal} = {}) {
  const pid = /^(\d+)\./.exec(args[1])?.[1];
  if (!pid) throw new Error("Screen queries require a full session ID");
  const deadline = performance.now() + timeout;
  const release = mac
    ? await macLock(join(dirname(registry), "screen-query-" + pid + ".lock"), deadline, signal)
    : await linuxQueryLock(pid, timeout, signal, operation);
  if (!release) throw new CommandTimeout(operation + " timed out waiting for the Screen query lock");
  try {
    return await queryLocked(args, operation, deadline, signal);
  } finally { await release(); }
}

async function linuxQueryLock(pid, timeout, signal, operation) {
  let lock;
  try { lock = await open("/proc/" + pid, "r"); }
  catch (error) {
    if (error.code === "ENOENT") throw new ScreenExited("The scodex terminal has exited");
    throw error;
  }
  try {
    // flock locks the open file description shared with this process. Keep it
    // open until the Screen client has exited, including on timeout or abort.
    const child = spawn("flock", ["-w", String(timeout / 1000), "-E", "75", "3"],
      {stdio: ["ignore", "ignore", "ignore", lock.fd], signal});
    const [code, exitSignal] = await once(child, "exit");
    signal?.throwIfAborted();
    if (code === 75) throw new CommandTimeout(operation + " timed out waiting for the Screen query lock");
    if (code !== 0) throw new Error(operation + " lock failed: " + (exitSignal || code));
    return () => lock.close();
  } catch (error) {
    await lock.close();
    throw error;
  }
}

async function queryLocked(args, operation, deadline, signal) {
  // Native Screen clients do not participate in BB's flock. Overlapping
  // queries can also exit successfully with an empty or misdirected reply.
  const query = args[args.indexOf("-Q") + 1];
  const reply = query === "info" ? /^\(\d+,\d+\)\/\(\d+,\d+\)/ : /^\d+:/;
  let pause = 25;
  for (;;) {
    const budget = Math.floor(deadline - performance.now());
    if (budget <= 0) throw new CommandTimeout(operation + " timed out waiting for a Screen query reply");
    try {
      const output = await command("screen", args, {operation, timeout: budget, signal});
      if (reply.test(output)) return output;
      throw new ScreenQueryBusy(operation + " received an incomplete or mismatched Screen query reply");
    } catch (error) {
      if (!(error instanceof ScreenQueryBusy) || deadline - performance.now() <= pause) throw error;
    }
    await delay(pause, undefined, {signal});
    pause = Math.min(pause * 2, 200);
  }
}

// An inspection can be repeated safely. Keep both attempts within the original
// per-command budget and leave keyboard input and other writes single-shot.
async function inspectScreen(operation, args, signal) {
  const run = operation === "windows" ? queryScreen : (args, options) => command("screen", args, options);
  const label = "screen " + operation;
  const deadline = performance.now() + 8000;
  try {
    return await run(args, {operation: label, timeout: 4000, signal});
  } catch (error) {
    if (!(error instanceof CommandTimeout)) throw error;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) throw error;
    return run(args, {operation: label + " (retry)", timeout: remaining, signal});
  }
}

// @echo returns the target window's OSC title to the caller without drawing
// a status notification over the last row of an attached terminal.
export async function codexWindowStatus(binding, signal) {
  const output = await inspectScreen("windows", ["-S", binding.id, "-p", binding.window, "-Q", "@echo", "-p", "%n:%h"], signal);
  const prefix = binding.window + ":";
  const row = output.split("\n").find(line => line.startsWith(prefix));
  const value = row?.slice(prefix.length);
  return ["Ready", "Working", "Thinking", "Waiting", "Starting"].includes(value) ? value : null;
}

export async function screenAttachment(input, signal) {
  const {id, window, pid, tty} = sameScreen(input);
  // Read the Codex PTY size without printing a Screen query over its form.
  const output = await command(mac ? "/bin/stty" : "stty", mac ? ["-f", tty, "size"] : ["-F", "/proc/" + pid + "/fd/0", "size"], {signal});
  const size = /^([1-9]\d*) ([1-9]\d*)$/.exec(output.trim());
  if (!size) throw new Error("The Codex terminal did not report its size.");
  return {id, window, rows: Number(size[1]), cols: Number(size[2])};
}

// -X acknowledges dispatch. A reply to a subsequent -Q from the same Screen
// server confirms it processed the hardcopy. Without a query, use a second
// file as the completion marker. Each observation owns its directory.
async function captureScreen(binding, tempDir, signal, query, history = false) {
  const directory = await mkdtemp(join(tempDir, "status-"));
  const path = join(directory, "viewport"), done = join(directory, "done");
  const target = ["-S", binding.id, "-p", binding.window, "-X", "hardcopy"];
  try {
    await inspectScreen("hardcopy", [...target, ...(history ? ["-h"] : []), path], signal);
    if (query) {
      const detail = await query();
      return {detail, viewport: await readFile(path, "utf8")};
    }
    await inspectScreen("hardcopy", [...target, done], signal);
    const deadline = Date.now() + 2000;
    while (!existsSync(done)) {
      if (Date.now() >= deadline) throw new Error("GNU Screen did not finish reading the terminal.");
      await delay(15, undefined, {signal});
    }
    return {detail: undefined, viewport: await readFile(path, "utf8")};
  } finally {
    for (const file of [path, done]) if (existsSync(file)) await unlink(file);
    await rmdir(directory);
  }
}

export async function readScreenViewport(binding, tempDir, signal) {
  const {detail: status, viewport} = await captureScreen(binding, tempDir, signal, () => codexWindowStatus(binding, signal));
  return {status, viewport};
}

function screenCellBytes(text) {
  return Buffer.from(Array.from(text, ch => ch.codePointAt(0) & 255)).toString("utf8");
}

function questionTextMatches(title, visible, clipped) {
  const rendered = title.replace(/^\s*`{3}[^\n]*$/gm, "");
  const compact = text => text.replace(/\s+/gu, "");
  const captured = compact(visible);
  return captured.length > 0 && [rendered, screenCellBytes(rendered)].map(compact).some(
    text => clipped ? text.length > captured.length && text.startsWith(captured) : text === captured);
}

// A long async question can fill the window before Codex draws the options
// and footer. Match the entire visible body to the structured tool request.
export function clippedQuestion(viewport, call) {
  if (!call?.id) return null;
  if (!viewport.startsWith("\n\n  ") || viewport.trim().split("\n").length < 3) return null;
  const matches = [];
  for (const [index, prompt] of call.prompts.entries()) {
    if (typeof prompt?.title !== "string") continue;
    const options = prompt.options ?? [];
    if (!Array.isArray(options) || options.some(o => typeof o !== "string")) continue;
    if (!questionTextMatches(prompt.title, viewport, true)) continue;
    matches.push({panel: JSON.stringify(["request_user_input_async", call.id, index]), title: prompt.title, options});
  }
  return matches.length === 1 ? matches[0] : null;
}

async function readClippedQuestion(binding, viewport, signal) {
  if (binding.shared || !binding.transcript || !viewport.startsWith("\n\n  ")) return null;
  return clippedQuestion(viewport, await latestQuestionCall(binding.transcript, signal));
}

function clippedReply(question) {
  const options = question.options.length > 0;
  return {heading:question.title, progress:"", choices:options ? [...question.options, "Other"] : [],
    reply:{panel:question.panel, options, free:!options, custom:options, async:true, itemId:question.panel}};
}

function formWaitReason(viewport, shared, form) {
  if (approvalPrompt(viewport)) return "Answer the approval shown above the message box.";
  if (form && !form.collapsed) return shared ? "Answer the open question in the shared terminal." :
    "Answer the open question in the question card above the message box.";
  return null;
}

function cursorWaitReason(viewport, info) {
  const composer = composerState(viewport, info);
  if (composer === "empty") return null;
  if (composer === "draft")
    return "Waiting for the draft in the terminal message box.";
  return "Waiting for the Codex message box to be ready for input.";
}

export function steerWaitReason(viewport, info, shared, clipped = null) {
  return formWaitReason(viewport, shared, clipped ?? questionView(viewport)) ?? cursorWaitReason(viewport, info);
}

// GNU Screen's info query paints the cursor position on the user's display.
// Only query it when dispatch actually needs to inspect the message box.
async function readCursorWaitReason(binding, viewport, signal) {
  const info = await queryScreen(["-S", binding.id, "-p", binding.window, "-Q", "info"], {signal});
  return cursorWaitReason(viewport, info);
}

// One host worker handles dispatch checks for every queued row. Keep one launch
// per conversation until its writer appears or the operator reopens it.
const resumeAttempts = new Map();
async function resumeClosedScreen(input, signal) {
  const name = input.id.slice(input.id.indexOf(".") + 1);
  const opening = "Reopening this Codex conversation. Your message is queued.";
  if ((await screenIds(signal)).some(id => id.slice(id.indexOf(".") + 1) === name)) return opening;
  if (resumeAttempts.has(input.session)) return resumeAttempts.get(input.session);
  let profile = "scodex", modelArgs = [], savedCwd;
  if (!new RegExp("^bb-codex-" + uuid + "$").test(name)) {
    let saved;
    try { saved = JSON.parse(await readFile(join(savedSessions, name + ".json"), "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (saved?.session_id !== input.session || saved.name !== name || saved.harness !== "codex" ||
        !/^scodex[\w.-]*$/.test(saved.profile))
      return "Reopen the original terminal to deliver this queued message. Its launcher profile is unavailable.";
    profile = saved.profile;
    modelArgs = saved.model_args ?? [];
    savedCwd = saved.cwd;
  }
  const root = process.env.CODEX_HOME || join(homedir(), ".codex");
  const paths = globSync(join(root, "sessions", "*", "*", "*", "rollout-*-" + input.session + ".jsonl"));
  const meta = paths.length === 1 && cliRollout(paths[0], input.session);
  if (!meta) return "The saved Codex conversation is unavailable. Your message is queued.";
  const cwd = savedCwd ?? meta.cwd;
  if (!cwd || !existsSync(cwd)) return "Restore the conversation’s working directory to deliver this queued message.";
  // Codex itself holds an exclusive lock. A writer in a different window
  // must keep ownership of this UUID.
  try {
    const path = join(root, "thread-writer-locks", input.session + ".lock");
    signal?.throwIfAborted();
    if (mac) {
      if (macLockBusy(path)) return "This conversation is open in another process. Your message is queued.";
    } else await exec("flock", ["-n", "-E", "75", path, "true"], {signal});
  } catch (error) {
    if (error.code === 75) return "This conversation is open in another process. Your message is queued.";
    throw error;
  }
  if (resumeAttempts.has(input.session)) return resumeAttempts.get(input.session);
  resumeAttempts.set(input.session, "Codex has not reopened. Open the original session to deliver your queued message.");
  await command("screen", ["-U", "-dmS", name, "-T", "xterm-256color", "scodex-cli", profile,
    "resume", input.session, ...modelArgs], {cwd, env: {...process.env, TERM: "xterm-256color", AIMOS_WORKDIR: cwd}, signal});
  return opening;
}

export async function readDispatchWaitReason(input, tempDir, signal, dataDir) {
  try {
    let eligible = Boolean(input.answerText && input.threadId);
    if (eligible && input.queuedMessageId) {
      const claim = chatAnswerClaim(dataDir, input.session, input.queuedMessageId);
      if (existsSync(claim)) {
        const target = JSON.parse(await readFile(claim, "utf8"));
        if (!target.stale) return {attachForAnswer:false};
        eligible = false;
      }
    }
    const binding = sameScreen(input);
    resumeAttempts.delete(input.session);
    if (binding.harness === "claude" && (await transcriptState("claude", binding.transcript))?.question)
      return "Answer Claude’s question above the message box.";
    if (binding.harness !== "codex") return null;
    const {viewport} = await captureScreen(binding, tempDir, signal);
    const clipped = await readClippedQuestion(binding, viewport, signal);
    const form = clipped ? clippedReply(clipped) : questionView(viewport);
    if (!binding.shared && eligible && (form?.reply?.custom || form?.reply?.free)) {
      const panel = form.reply.panel;
      const key = approvalKey(binding, panel, await latestQuestionId(binding.transcript, signal));
      const path = chatAnswerPath(dataDir, binding.session, input.threadId, input.answerText);
      const tmp = path + "." + randomUUID();
      await writeFile(tmp, JSON.stringify({panel, key}), {mode: 0o600});
      await rename(tmp, path);
      return {attachForAnswer:Boolean(form.reply.itemId)};
    }
    return formWaitReason(viewport, binding.shared, form) ??
      (input.steer ? await readCursorWaitReason(binding, viewport, signal) : null);
  } catch (error) {
    if (error instanceof ScreenSessionChanged) return "Message queued until the original Codex conversation is open.";
    if (error instanceof CommandTimeout || error instanceof ScreenQueryBusy) return "Message queued while sagent checks the terminal.";
    if (error instanceof ScreenIdentityPending) return "Codex is opening this conversation.";
    if (error instanceof ScreenExited) {
      if (!input.resume) return "Message queued while sagent reconnects.";
      return await resumeClosedScreen(input, signal);
    }
    throw error;
  }
}

export function approvalKey(binding, viewport, revision = binding.transcript && statSync(binding.transcript).size) {
  // Including the transcript position distinguishes successive calls with
  // identical wording. Navigation within the same form does not change it.
  const lines = viewport.trimEnd().split("\n");
  const start = lines.findLastIndex(row => /^\s*(?:Field \d+\/\d+|Would you like to (?:run the following command|grant these permissions)\?)/i.test(row));
  const form = lines.slice(Math.max(0, start)).map(row => row.trim()
    .replace(/^(Field \d+\/\d+) \(\d+ required unanswered\)$/i, "$1")
    .replace(/^[›:>❯]\s+(?=\d+\. (?:Allow\s+Run the tool|Cancel\s+Cancel this tool|Yes,|No,))/u, "")
  ).join(" ").replace(/\s+/g, " ");
  return createHash("sha256").update(JSON.stringify([binding.id, binding.pid, binding.window,
    binding.session, revision, form])).digest("hex");
}

// On GNU Screen 4.x hardcopy can contain only the low byte of each terminal
// cell. Compare the complete visible form in either native representation.
export function sameQuestionPanel(visible, captured) {
  if (visible === captured) return true;
  return screenCellBytes(visible).trim() === captured.trim();
}

// A -Q windows query flashes a display message in attached clients. Reading
// a form during keyboard navigation must let Codex repaint immediately.
async function readQuestionForm(binding, context) {
  const {viewport} = await captureScreen(binding, context.tempDir, context.signal);
  const form = questionView(viewport);
  if (form) return form;
  const question = await readClippedQuestion(binding, viewport, context.signal);
  return question ? clippedReply(question) : null;
}

async function currentQuestion(input, context) {
  const binding = sameScreen(input);
  if (binding.shared) return null;
  if (binding.harness === "claude") {
    const question = (await transcriptState("claude", binding.transcript))?.question;
    if (!question || input.panel !== question.panel) return null;
    return {binding, question, key:approvalKey(binding, question.panel, question.panel)};
  }
  const form = await readQuestionForm(binding, context);
  if (!form?.reply || !sameQuestionPanel(input.panel, form.reply.panel)) return null;
  // Background tool output advances the rollout while the same question is open.
  const questionId = await latestQuestionId(binding.transcript, context.signal);
  return {binding, form, key: approvalKey(binding, form.reply.panel, questionId)};
}

export async function prepareReply(input, context) {
  return (await currentQuestion(input, context))?.key ?? null;
}

function answerHash(text) {
  return createHash("sha256").update(text).digest("hex");
}

function chatAnswerPath(directory, session, thread, text) {
  return join(directory, session + ".chat-answer-" + answerHash(JSON.stringify([thread, text])));
}

function chatAnswerClaim(directory, session, request) {
  return join(directory, session + ".answer-request-" + answerHash(request));
}

// Claim the dispatch hook's question for this BB request. A replay uses the
// same panel and reply receipt even after Codex has advanced to another form.
export async function deliverChatAnswer(binding, thread, request, text, context) {
  const path = chatAnswerPath(context.dataDir, binding.session, thread, text);
  const claim = chatAnswerClaim(context.dataDir, binding.session, request);
  if (!existsSync(path) && !existsSync(claim)) return false;
  const release = await lockTurn(context.dataDir, binding.session);
  try {
    let target;
    try { target = JSON.parse(await readFile(claim, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      try { await rename(path, claim); }
      catch (err) { if (err.code === "ENOENT") return false; throw err; }
      target = JSON.parse(await readFile(claim, "utf8"));
    }
    if (target.sent) return true;
    if (target.stale) return false;
    const sent = await submitQuestionReply({...binding, ...target, answer:{kind:"text", text}}, context);
    const tmp = claim + "." + randomUUID();
    await writeFile(tmp, JSON.stringify(sent ? {sent:true} : {stale:true}), {mode:0o600});
    await rename(tmp, claim);
    return sent;
  } finally { release(); }
}

async function confirmClippedReply(path, receipt, signal) {
  const file = await open(path);
  try {
    let offset = receipt.offset;
    const deadline = Date.now() + 4000;
    do {
      signal?.throwIfAborted();
      const end = await boundary(file, (await file.stat()).size);
      for await (const record of records(file, offset, end)) {
        const text = record.message?.text;
        const tag = "<send_user_message_question_reply>";
        if (record.message?.role !== "user" || !text?.startsWith(tag + "\n") ||
            !text.endsWith("\n</send_user_message_question_reply>")) continue;
        const answers = JSON.parse(text.slice(tag.length, text.lastIndexOf("</")));
        if (Array.isArray(answers) && answers.some(a => a.questionItemId === receipt.itemId && typeof a.answer === "string" &&
            answerHash(a.answer) === (receipt.answerHash ?? answerHash(receipt.answer))))
          return true;
      }
      offset = end;
      await delay(120, undefined, {signal});
    } while (Date.now() < deadline);
    throw new Error("Codex has not confirmed this answer yet.");
  } finally { await file.close(); }
}

function questionWindow(binding, target, original, height) {
  const resize = rows => command("screen", [...target, "width", "-w", String(original.cols), String(rows)]);
  async function restore() {
    const now = await screenAttachment(binding);
    if (now.rows === height && now.cols === original.cols) await resize(original.rows);
  }
  async function expand(signal) {
    // Creating the BB terminal returns before screen -x has attached.
    // A detached Screen silently ignores width -w.
    for (let attempt = 0; attempt < 20; attempt++) {
      const now = await screenAttachment(binding, signal);
      if (now.cols !== original.cols || now.rows !== original.rows) return;
      await resize(height);
      await delay(75);
    }
    throw new Error("sagent could not expand the question window.");
  }
  return {expand, restore};
}

// Codex cannot submit an option that its layout has no room to render.
// Only resize the bound Screen window, for the duration of an explicit answer.
async function revealClippedOptions(binding, form, context, target) {
  const original = await screenAttachment(binding, context.signal);
  const lines = [form.heading, ...form.choices].join("\n").split("\n");
  const height = Math.max(original.rows + 1, 20 + lines.reduce((n, line) =>
    n + Math.max(1, Math.ceil(line.length * 2 / Math.max(1, original.cols - 6))), 0));
  const {expand, restore} = questionWindow(binding, target, original, height);
  try {
    await expand(context.signal);
    for (let i = 0; i < 20; i++) {
      await delay(75);
      const seen = await readQuestionForm(binding, context);
      if (seen?.reply?.async && !seen.reply.itemId && seen.heading &&
          questionTextMatches(form.heading, seen.heading + "\n" + seen.body, false) &&
          seen.choices.length === form.choices.length && seen.choices.every((c,j) => sameQuestionPanel(form.choices[j], c)) &&
          JSON.parse(form.reply.itemId)[1] === await latestQuestionId(binding.transcript, context.signal))
        return {seen, restore};
    }
    throw new Error("Codex did not display the answer controls for this question.");
  } catch (error) { await restore(); throw error; }
}

async function pasteAnswer(target, text, tempDir, submit) {
  const dir = await mkdtemp(join(tempDir, "answer-"));
  const path = join(dir, "text");
  try {
    await writeFile(path, "\x1b[200~" + text.replaceAll("\n", "\r\n") + "\x1b[201~" + (submit ? "\r" : ""), {mode: 0o600});
    await command("screen", [...target, "readreg", "Q", path]);
    try { await command("screen", [...target, "paste", "Q"]); }
    finally { await command("screen", [...target, "register", "Q", ""]); }
  } finally {
    if (existsSync(path)) await unlink(path);
    await rmdir(dir);
  }
}

async function submitClaudeAnswers(binding, question, answers, context) {
  if (answers.some(({indices, text}, i) => {
    const item = question.questions[i];
    const count = indices.length + Number(!!text.trim());
    return !count || (!item.multiSelect && count !== 1) || new Set(indices).size !== indices.length ||
      indices.some(n => n > item.options.length) || item.options.length > 8;
  })) return false;

  async function readForm() {
    const live = sameScreen(binding);
    if (live.pid !== binding.pid || live.id !== binding.id) return null;
    const {viewport} = await captureScreen(live, context.tempDir, context.signal);
    return claudeForm(viewport);
  }
  async function waitFor(matches) {
    const deadline = Date.now() + 3000;
    do {
      const form = await readForm();
      if (form && matches(form)) return form;
      await delay(80);
    } while (Date.now() < deadline);
    throw new Error("Claude changed the form. Check the current answers in Control screen.");
  }
  const offset = (await stat(binding.transcript)).size;
  for (const [i, item] of question.questions.entries()) {
    const {indices, text} = answers[i];
    const matches = form => !form.review && form.multi === item.multiSelect &&
      questionTextMatches(item.question, form.title, false);
    const form = await waitFor(matches);
    if (form.checked.length || !form.custom || form.editing) return false;
    for (const n of indices) {
      await key(binding, String(n));
      if (item.multiSelect) await waitFor(f => matches(f) && f.checked.includes(n));
    }
    if (text.trim()) {
      const other = item.options.length + 1;
      await key(binding, String(other));
      await waitFor(f => matches(f) && (item.multiSelect ? f.checked.includes(other) : f.editing));
      await pasteAnswer(["-S", binding.id, "-p", binding.window, "-X"], text.trim(), context.tempDir, false);
      await delay(200);
      const edited = await readForm();
      if (!edited || !matches(edited)) return false;
      await key(binding, "\r");
    }
    if (item.multiSelect) {
      if (answers.length > 1) {
        await waitFor(matches);
        await key(binding, "\x1b[C");
      } else {
        for (let step = 0; step <= item.options.length; step++) {
          const seen = await waitFor(matches);
          if (seen.submit) break;
          await key(binding, "\x1b[B");
          await delay(80);
        }
        await waitFor(f => matches(f) && f.submit);
        await key(binding, "\r");
      }
    }
  }
  if (answers.length > 1) {
    await waitFor(form => form.review);
    await key(binding, "1");
  }
  const callId = JSON.parse(question.panel)[2];
  const file = await open(binding.transcript);
  try {
    let pos = offset;
    const deadline = Date.now() + 5000;
    do {
      const end = await boundary(file, (await file.stat()).size);
      for await (const {event, next} of records(file, pos, end)) {
        pos = next;
        const content = event.message?.content;
        if (event.type !== "user" || !Array.isArray(content)) continue;
        const result = content.find(b => b.type === "tool_result" && b.tool_use_id === callId);
        if (result) return !result.is_error;
      }
      await delay(100);
    } while (Date.now() < deadline);
    throw new Error("Claude has not confirmed the answers yet.");
  } finally { await file.close(); }
}

export async function replyQuestion(input, context) {
  const release = await lockTurn(context.dataDir, input.session);
  try { return await submitQuestionReply(input, context); }
  finally { release(); }
}

async function submitQuestionReply(input, context) {
  let expanded;
  try {
    const receipt = join(context.dataDir, input.session + ".question-reply");
    const digest = createHash("sha256").update(JSON.stringify([input.key, input.answer])).digest("hex");
    try {
      const [key, previous, pending] = (await readFile(receipt, "utf8")).split("\n");
      if (key === input.key) {
        if (previous !== digest) return false;
        return pending ? await confirmClippedReply(sameScreen(input).transcript, JSON.parse(pending), context.signal) : true;
      }
    }
    catch (e) { if (e.code !== "ENOENT") throw e; }
    const current = await currentQuestion(input, context);
    if (!current || current.key !== input.key) return false;
    const {binding, form} = current;
    if (current.question) {
      if (input.answer.kind !== "claude") return false;
      const {answers} = input.answer;
      const {questions} = current.question;
      if (answers.length !== questions.length) return false;
      const original = await screenAttachment(binding, context.signal);
      const height = claudeFormRows(questions, answers, original.cols);
      if (height > original.rows) {
        expanded = questionWindow(binding, ["-S", binding.id, "-p", binding.window, "-X"], original, height);
        await expanded.expand(context.signal);
      }
      if (!await submitClaudeAnswers(binding, current.question, answers, context)) return false;
      await writeFile(receipt + ".tmp", input.key + "\n" + digest, {mode:0o600});
      await rename(receipt + ".tmp", receipt);
      return true;
    }
    if (input.answer.kind === "claude") return false;
    const reply = form.reply;
    if (input.answer.kind === "choice" && (!reply.options || input.answer.index < 1 ||
        input.answer.index > form.choices.length - Number(reply.custom))) return false;
    const confirmation = reply.itemId ? {offset:(await stat(binding.transcript)).size, itemId:reply.itemId,
      answerHash:answerHash(input.answer.kind === "choice" ? form.choices[input.answer.index - 1] : input.answer.text.trim())} : null;
    const target = ["-S", binding.id, "-p", binding.window, "-X"];
    if (reply.itemId) expanded = await revealClippedOptions(binding, form, context, target);
    if (input.answer.kind === "choice") {
      const n = input.answer.index;
      // The async question widget selects a numbered option and submits on Enter.
      // Plan-mode widgets commit the digit themselves.
      await command("screen", [...target, "stuff", String(n)]);
      if (expanded) {
        for (let i = 0; i < 12; i++) {
          await delay(75);
          const seen = await readQuestionForm(binding, context);
          if (!seen?.reply || seen.heading !== expanded.seen.heading ||
              JSON.stringify(seen.choices) !== JSON.stringify(expanded.seen.choices)) break;
          if (seen.reply.selected === n) {
            await key(binding, "\r");
            break;
          }
        }
      }
    } else {
      const text = input.answer.text;
      if ((!reply.free && !reply.custom) || !text.trim() || /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) return false;
      if (reply.custom && !reply.async) {
        // A digit commits a Plan-mode option immediately. Move the highlight
        // first so Codex attaches the typed note to "None of the above".
        const steps = form.choices.length - reply.selected;
        if (steps > 0) {
          await command("screen", [...target, "stuff", "\x1b[B".repeat(steps)]);
          let ready = false;
          for (let i = 0; i < 45 && !ready; i++) {
            await delay(100);
            const moved = await readQuestionForm(binding, context);
            if (!moved?.reply || moved.heading !== form.heading || moved.progress !== form.progress ||
                JSON.stringify(moved.choices) !== JSON.stringify(form.choices)) return false;
            ready = moved.reply.selected === form.choices.length;
          }
          if (!ready) return false;
        }
      }
      await pasteAnswer(target, text, context.tempDir, true);
    }
    // GNU Screen accepted the input. The terminal may repaint later, especially
    // between Plan questions. A retry of this delivery must not press another key.
    await writeFile(receipt + ".tmp", input.key + "\n" + digest + (confirmation ? "\n" + JSON.stringify(confirmation) : ""), {mode: 0o600});
    await rename(receipt + ".tmp", receipt);
    return confirmation ? await confirmClippedReply(binding.transcript, confirmation, context.signal) : true;
  } finally {
    await expanded?.restore();
  }
}

export async function focusQuestion(input, context) {
  const release = await lockTurn(context.dataDir, input.session);
  try {
    const binding = sameScreen(input);
    if (binding.shared || !(await readQuestionForm(binding, context))?.collapsed) return false;
    await command("screen", ["-S", binding.id, "-p", binding.window, "-X", "stuff", "\x1b[1;2D"]);
    return true;
  } finally { release(); }
}

export async function answerApproval(input, context) {
  const release = await lockTurn(context.dataDir, input.session);
  try {
    const binding = sameScreen(input);
    const {viewport} = await readScreenViewport(binding, context.tempDir);
    if (!approvalPrompt(viewport) || approvalKey(binding, viewport) !== input.key) return false;
    const form = questionView(viewport);
    if (!form?.canAnswer || (input.allow && !form.canAllow)) return false;
    if (binding.shared && (!input.panel || resolveScreen(binding.id).session !== binding.session)) return false;
    if (input.panel && !sameQuestionPanel(input.panel, form.approvalPanel)) return false;
    if (form.permissionChoices || input.permissionKey) {
      if (!input.panel || !form.permissionChoices?.some(option => option.key === input.permissionKey) ||
          input.allow !== (input.permissionKey !== "d")) return false;
      await command("screen", ["-S", binding.id, "-p", binding.window, "-X", "stuff", input.permissionKey]);
      return true;
    }
    const shell = form.command;
    await command("screen", ["-S", binding.id, "-p", binding.window, "-X", "stuff", input.allow ? (shell ? "y" : "\r") : "\x1b"]);
    return true;
  } finally { release(); }
}

// Claude records the model of every reply; Grok records it with every prompt.
async function transcriptState(harness, transcript) {
  if (!transcript) return;
  let file;
  try { file = await open(transcript); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  try {
    const size = (await file.stat()).size, length = Math.min(size, 262144);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split("\n");
    if (harness === "claude") {
      lines.pop(); // A partial final record may still be in flight.
      return claudeTranscriptState(length < size ? lines.slice(1) : lines);
    }
    // The first line is cut off unless the whole file was read.
    for (let i = lines.length - 1; i >= (length < size ? 1 : 0); i--) {
      if (!lines[i].includes('"modelId"')) continue;
      try {
        const row = JSON.parse(lines[i]);
        const model = row.params?.update?._meta?.modelId;
        if (typeof model === "string" && model && model !== "<synthetic>") return {model};
      } catch {}
    }
  } finally { await file.close(); }
}

export async function readScreenState(binding, tempDir, signal) {
  if (binding.harness !== "codex") {
    const {model, question} = await transcriptState(binding.harness, binding.transcript) ?? {};
    if (question) return {status:null, state:{harness:"claude", mode:null, model, activity:"Questions",
      questionKind:"blocking", questionVisible:true, claudeQuestion:question}};
    const trust = binding.harness === "grok" && !binding.transcript && await grokTrustPath(binding, tempDir);
    return {status: null, state: {harness: binding.harness, mode: null, activity: trust ? "Approval required" : null, ...(model && {model})}};
  }
  const {status, viewport} = await readScreenViewport(binding, tempDir, signal);
  // Only a dedicated, visible footer can reflect an idle /model change
  // before the next turn. Shared windows may display a different thread.
  const footer = binding.shared ? {} : codexFooterModel(viewport);
  const model = footer.model ? footer : await transcriptModel(binding.transcript, signal);
  const clipped = await readClippedQuestion(binding, viewport, signal);
  const visual = clipped ? {activity:"Questions", questionKind:"queued"} : screenState(status, viewport);
  const planning = await planningMode(binding.transcript, signal) || (!binding.shared && visual?.mode === "Plan mode");
  const turnMode = visual?.activity === "Working" && !binding.shared ? undefined : await lastTurnMode(binding.transcript, signal);
  return {status, state: {...visual, ...model, turnMode, ...(binding.shared && {shared:true}), ...(clipped && {clippedQuestion:clipped}), mode: visual?.mode ?? null, activity: visual?.activity ?? null, planning,
    ...(!binding.shared && visual?.questionKind && {questionVisible: true}),
    ...(visual?.activity === "Approval required" && {approvalKey: approvalKey(binding, viewport),
      ...(binding.shared && {sharedApprovalTerminal: binding.id.slice(binding.id.indexOf(".") + 1)})})}};
}

// A transcript remains readable after its writer exits. A resumed screen can
// own the same conversation under a new PID.
export function hasLiveWriter(binding) {
  try { return locateWriter(binding); }
  catch (error) {
    // Linux can stop exposing a dying process's fds before removing its PID.
    // A temporarily unreadable owner is not evidence of an interrupted turn.
    if (error.code === "EACCES" || error.code === "EPERM") return null;
    throw error;
  }
}

function locateWriter(binding) {
  if (mac || (binding.harness && binding.harness !== "codex")) {
    try {
      Object.assign(binding, sameScreen(binding));
      return true;
    } catch (error) {
      if (error instanceof ScreenExited || error instanceof ScreenIdentityPending || error instanceof ScreenSessionChanged) return false;
      throw error;
    }
  }
  try {
    if (readlinkSync(binding.writerFd) === binding.writerLock && holdsWriterLock(binding.pid, binding.writerFd)) return true;
  } catch (error) { if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error; }
  const name = currentName(binding.id) ?? binding.id.slice(binding.id.indexOf(".") + 1);
  let record;
  try { record = JSON.parse(readFileSync(join(registry, name + ".json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return false; throw error; }
  const id = record.screen_pid + "." + name;
  if (!registered(id)) return false;
  const clients = clientsFor(record, id, "codex");
  if (clients.length > 1) return null;
  for (const client of clients) {
    try {
      const writerFd = clientDescriptors(client).get(binding.writerLock);
      if (writerFd) {
        Object.assign(binding, client, {id, writerFd});
        return true;
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  return false;
}

function assertScreenProcess(id) {
  const pid = Number(id.split(".")[0]);
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("Invalid screen PID");
  try { process.kill(pid, 0); }
  catch (error) {
    if (error.code === "ESRCH") throw new ScreenExited("The scodex terminal has exited");
    throw error;
  }
}

export function sameScreen(binding) {
  const match = /^(\d+)\.([\w.-]+)$/.exec(binding.id);
  if (!match) throw new Error("Invalid screen ID");
  let name = currentName(binding.id);
  if (!name && !screenRecord(match[2])) {
    try { process.kill(Number(match[1]), 0); }
    catch (error) { if (error.code === "ESRCH") name = binding.session && relocatedName(binding); }
  }
  name ??= match[2];
  const record = screenRecord(name);
  if (!record) {
    assertScreenProcess(binding.id);
    throw new ScreenIdentityPending("The scodex terminal is waiting for registration: " + name);
  }
  const id = record.screen_pid + "." + name;
  assertScreenProcess(id);
  return resolveScreen(id, binding.session);
}

// The launcher can replace its PID and registration between queue admission
// and bridge resume. Wait only before input, and require the original UUID.
export async function waitForScreenBinding(binding) {
  const deadline = performance.now() + 4000;
  for (;;) {
    try { return sameScreen(binding); }
    catch (error) {
      if (!(error instanceof ScreenIdentityPending || error instanceof ScreenExited)) throw error;
      if (performance.now() >= deadline) throw new Error(registrationBeforeInput, {cause:error});
      await delay(150);
    }
  }
}

// A screen BB created is named from its chat title once BB has titled the chat.
// `sagent rename` renames the screen and moves its launcher record.
export async function nameScreen(id, title, signal) {
  const record = registered(id);
  const name = id.slice(id.indexOf(".") + 1);
  if (!record || !bbScreenName.test(name)) return null;
  const {ids} = await screenSnapshot(signal);
  let files = [];
  try { files = readdirSync(registry); } catch (error) { if (error.code !== "ENOENT") throw error; }
  const taken = new Set([...ids.map(i => i.slice(i.indexOf(".") + 1)), ...files.map(f => f.replace(/\.json$/, ""))]);
  const next = screenNameFromTitle(title, taken);
  if (!next) return null;
  await command("sagent", ["--profile", record.profile, "rename", name, next], {signal});
  return next;
}

export async function newScreen(cwd, ownerThreadId, harness = "codex") {
  const {launcher, launchProfile, name: label} = harnesses[harness];
  const name = acpRoot ? "acp-" + randomUUID().slice(0,18) : "bb-" + harness + "-" + randomUUID();
  await command("screen", ["-U", "-dmS", name, "-T", "xterm-256color", launcher, launchProfile], {
    cwd, env: {...process.env, TERM: "xterm-256color", AIMOS_WORKDIR: cwd, BB_SCREEN_OWNER: name + "/" + ownerThreadId,
      ...(acpRoot && {SCREEN_FULL_ACCESS: "0"})},
  });
  let id;
  // The launcher writes its registry and the CLI opens its thread lock asynchronously.
  let failure;
  // Claude and Grok can spend half a minute connecting MCP servers.
  for (let i = 0; i < (harness === "codex" ? 60 : 200); i++) {
    id ??= (await listScreens()).find(s => s.name === name)?.id;
    if (id) {
      try {
        const binding = sameScreen({id});
        if (binding.ownerThreadId !== ownerThreadId) throw new Error("The new terminal belongs to another chat.");
        if (harness === "codex") return binding;
        const {viewport} = await captureScreen(binding, tmpdir());
        if (externalReady(viewport) || (harness === "grok" && grokWorkspaceTrust(viewport))) return binding;
        failure = new Error(label + " did not finish starting in " + name);
      } catch (error) {
        failure = error;
        if (acpRoot && harness === "codex" && i >= 5 && i % 5 === 0) {
          const {viewport} = await captureScreen({id,window:"0"},tmpdir());
          if (viewport.includes("Trust this folder?") && viewport.includes("Trust and continue")) {
            failure = Object.assign(new Error("Codex requires folder trust in the terminal"), {rpcCode:-32000});
            break;
          }
        }
      }
    }
    await delay(200);
  }
  // This randomly named session was created by this call.
  if (id && registered(id)) await command("screen", ["-S", id, "-X", "quit"]);
  throw failure ?? new Error(label + " did not start in " + name);
}

export async function grokTrustPath(binding, tempDir) {
  if (binding.harness !== "grok" || binding.transcript) return;
  const live = sameScreen(binding);
  if (!live.transcript && grokWorkspaceTrust((await captureScreen(live, tempDir)).viewport))
    return mac ? live.cwd : readlinkSync("/proc/" + live.pid + "/cwd");
}

export async function answerGrokTrust(binding, tempDir, path, allow, signal) {
  if (await grokTrustPath(binding, tempDir) !== path)
    throw new Error("The Grok workspace question has changed. Check the terminal.");
  signal.throwIfAborted();
  await key(binding, allow ? "y" : "n");
  if (!allow) return;
  for (let attempt = 0; attempt < 200; attempt++) {
    await delay(200, undefined, {signal});
    if (externalReady((await captureScreen(sameScreen(binding), tempDir, signal)).viewport)) return;
  }
  throw new Error("Grok has not opened its message box after workspace approval.");
}

export async function key(binding, value) {
  const live = sameScreen(binding);
  if (live.shared) throw new Error("Select the conversation in the terminal before using keyboard control on a shared screen");
  await command("screen", ["-S", live.id, "-p", live.window, "-X", "stuff", value]);
}

// /status prints the UUID of the conversation currently receiving keyboard input.
// A capped hardcopy can discard an older card while adding the new one.
function statusCards(view) {
  return view.split(/^\/status[ \t]*$/m).slice(1);
}

export function focusedSession(before, after) {
  const cards = statusCards(after);
  if (!cards.length) return;
  if (cards.length <= statusCards(before).length) {
    // Align the first retained lines in both snapshots. An ambiguous or missing
    // overlap cannot establish which old headers have actually scrolled out.
    const prefix = "\n" + after.split("\n", 8).join("\n") + "\n";
    const history = "\n" + before;
    const start = history.indexOf(prefix);
    if (start <= 0 || history.indexOf(prefix, start + 1) >= 0 ||
        ("\n" + after).indexOf(prefix, 1) >= 0 || cards.length <= statusCards(before.slice(start)).length) return;
  }
  const block = cards.at(-1).trimStart().split(/\n(?=\S)/, 1)[0];
  if (!block.startsWith(">_ OpenAI Codex (v")) return;
  return /^[ \t]+Session:[ \t]+([0-9a-f-]{36})[ \t]*$/m.exec(block)?.[1];
}

// Codex 0.174 displays /status in a modal. Ignore status examples in the
// transcript and read the UUID only from the Session tab of the visible panel.
export function statusDialog(viewport) {
  const header = /^\s*>_ Session status[ \t]+v[\d.]+[ \t]*$/gm;
  const start = [...viewport.matchAll(header)].at(-1)?.index;
  if (start === undefined) return null;
  const panel = viewport.slice(start);
  if (!/^\s*Overview\s+Configuration\s+Session\s*$/m.test(panel) ||
      !/^[^\n]*\btabs\b[^\n]*\besc close\s*$/i.test(panel.trimEnd().split("\n").at(-1))) return null;
  const session = new RegExp("^[ \\t]+Session:[ \\t]+(" + uuid + ")[ \\t]*$", "m").exec(panel)?.[1];
  if (session) return {tab:"session", session};
  if (/^[ \t]+Model provider:/m.test(panel)) return {tab:"configuration"};
  if (/^[ \t]+Token usage:/m.test(panel)) return {tab:"overview"};
  return {tab:"unknown"};
}

// The viewport and cursor are separate Screen observations. During a redraw
// the cursor can already point to the next frame. Sample again before routing.
export async function composerWaitReason(live, tempDir, signal) {
  const deadline = performance.now() + 3000;
  let reason;
  do {
    const {viewport} = await captureScreen(live, tempDir, signal);
    reason = formWaitReason(viewport, live.shared, questionView(viewport)) ?? await readCursorWaitReason(live, viewport, signal);
    if (!reason) return null;
    await delay(120, undefined, {signal});
  } while (performance.now() < deadline);
  return reason;
}

async function verifyFocusedSession(live, tempDir, turnStillActive) {
  const window = ["-S", live.id, "-p", live.window];
  const signal = AbortSignal.timeout(12000);
  const history = async () => (await captureScreen(live, tempDir, signal, undefined, true)).viewport;
  const dialog = async signal => statusDialog((await captureScreen(live, tempDir, signal)).viewport);
  let opened = false, advanced;
  try {
    const previous = await history();
    const reason = await composerWaitReason(live, tempDir, signal);
    if (reason) throw new ScreenFocusUnavailable(reason);
    // Send the complete paste and the Enter key in order, even when Codex is
    // busy and hasn't redrawn its editor yet. Only its reply confirms focus.
    await command("screen", [...window, "-X", "stuff", "\x1b[200~/status\x1b[201~\r"], {signal});
    opened = true;
    for (;;) {
      await delay(200, undefined, {signal});
      if (turnStillActive && !await turnStillActive()) return false;
      const panel = await dialog(signal);
      if (panel && !panel.session) {
        if (["overview", "configuration"].includes(panel.tab) && advanced !== panel.tab) {
          await command("screen", [...window, "-X", "stuff", "\x1b[C"], {signal});
          advanced = panel.tab;
        }
        continue;
      }
      const session = panel?.session ?? focusedSession(previous, await history());
      if (!session) continue;
      if (session !== live.session) throw new ScreenFocusUnavailable("The selected terminal conversation differs from this BB chat.");
      return true;
    }
  } catch (error) {
    if (signal.aborted) throw new ScreenFocusUnavailable("Codex did not confirm the selected conversation within 12 seconds.");
    throw error;
  } finally {
    if (opened) {
      const cleanup = AbortSignal.timeout(2500);
      if (await dialog(cleanup)) {
        await command("screen", [...window, "-X", "stuff", "\x1b"], {signal:cleanup});
        while (await dialog(cleanup)) await delay(50, undefined, {signal:cleanup});
      }
    }
  }
}

export async function interruptScreen(binding, tempDir, turnStillActive) {
  const live = sameScreen(binding);
  // Claude and Grok interrupt the running turn on Escape.
  if (live.harness !== "codex") {
    if (await turnStillActive()) await command("screen", ["-S", live.id, "-p", live.window, "-X", "stuff", "\x1b"]);
    return;
  }
  if (live.shared && !await verifyFocusedSession(live, tempDir, turnStillActive)) return;
  // Escape dismisses an approval or an expanded follow-up question first.
  // Only interrupt again after the same turn shows its working composer.
  const before = await readScreenViewport(live, tempDir);
  const dismissesForm = approvalPrompt(before.viewport) || questionView(before.viewport)?.async === true ||
    Boolean(await readClippedQuestion(live, before.viewport));
  async function escape() {
    if (!await turnStillActive()) return false;
    const target = sameScreen(binding);
    if (target.pid !== live.pid || target.id !== live.id || target.window !== live.window || target.shared !== live.shared)
      throw new Error("The scodex terminal changed during Stop. Retry the request.");
    await command("screen", ["-S", target.id, "-p", target.window, "-X", "stuff", "\x1b"]);
    return true;
  }
  if (!await escape() || !dismissesForm || live.shared) return;
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && await turnStillActive()) {
    await delay(100);
    const {status, viewport} = await readScreenViewport(live, tempDir);
    if (!["Working", "Thinking", "Waiting"].includes(status) || approvalPrompt(viewport)) continue;
    const info = await queryScreen(["-S", live.id, "-p", live.window, "-Q", "info"]);
    if (emptyComposer(viewport, info)) {
      await escape();
      return;
    }
  }
}

// Recheck focus and the draft under the same lock as a normal BB submission.
// Model choices for the header button. Grok's model is fixed by its launcher key.
export async function screenModels(binding, signal) {
  const live = sameScreen(binding);
  if (live.harness === "codex") return listCodexModels(live, signal);
  if (live.harness === "claude") return claudeModels;
  return [];
}

// Read only new local command output. A cached conversation may require an
// additional confirmation before Claude applies the requested model.
async function confirmClaudeModel(live, context, model, start) {
  const file = await open(live.transcript);
  let offset = start, confirmedDialog = false;
  try {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      const size = (await file.stat()).size;
      if (size > offset) {
        const end = await boundary(file, size);
        for await (const record of records(file, offset, end)) {
          offset = record.next;
          if (record.offset >= start && claudeModelReceipt(record.event, model)) return;
        }
      }
      if (!confirmedDialog) {
        const target = sameScreen(live);
        const {viewport} = await captureScreen(target, context.tempDir);
        if (claudeSwitchConfirmation(viewport, model)) {
          await key(target, "\r");
          confirmedDialog = true;
        }
      }
      await delay(120);
    }
    throw new Error("Claude did not confirm the requested model change. Check the terminal.");
  } finally { await file.close(); }
}

// Claude saves /model globally before it records the command result.
async function restoreClaudeDefault(settings, saved, selected) {
  const current = JSON.parse(await readFile(settings, "utf8"));
  if (current.model !== selected) return;
  if (current.model !== saved.model) {
    if (saved.model === undefined) delete current.model;
    else current.model = saved.model;
    const pending = settings + "." + randomUUID();
    await writeFile(pending, JSON.stringify(current, null, 2) + "\n", {mode: saved.mode});
    await chmod(pending, saved.mode);
    await rename(pending, settings);
  } else if (((await stat(settings)).mode & 0o777) !== saved.mode) await chmod(settings, saved.mode);
}

// Types /model into an idle terminal with an empty composer, then waits for the change.
export async function setScreenModel(binding, model, effort, context) {
  const release = await lockTurn(context.dataDir, binding.session);
  try {
    const live = sameScreen(binding);
    const options = await screenModels(live);
    const choice = options.find(option => option.id === model);
    if (!choice) throw new Error("This terminal does not offer the model " + model + ".");
    if (effort && !choice.efforts.includes(effort)) throw new Error(choice.label + " does not support " + effort + " effort.");
    if (live.shared) throw new Error("Select the conversation in the terminal before changing its model.");
    const pre = ["-S", live.id, "-p", live.window];
    const dir = await mkdtemp(join(context.tempDir, "model-"));
    const path = join(dir, "viewport"), input = join(dir, "command");
    try {
      if (live.harness === "codex") {
        await command("screen", [...pre, "-X", "hardcopy", path]);
        if (!emptyComposer(await readFile(path, "utf8"), await queryScreen([...pre, "-Q", "info"])))
          throw new Error("Finish the open form or terminal draft before changing the model.");
        if (await codexWindowStatus(live) !== "Ready") throw new Error("Change the model when the terminal is idle.");
      }
      // Claude's /model also saves the choice as the default of new sessions. Keep that default.
      const settings = live.harness === "claude" && join(mac ? live.configDir : readFileSync("/proc/" + live.pid + "/environ", "utf8").split("\0")
        .find(v => v.startsWith("CLAUDE_CONFIG_DIR="))?.slice(18) || join(homedir(), ".claude"), "settings.json");
      const saved = settings && existsSync(settings) ?
        {model: JSON.parse(await readFile(settings, "utf8")).model, mode: (await stat(settings)).mode & 0o777} : undefined;
      const start = live.harness === "claude" ? (await stat(live.transcript)).size : 0;
      const value = "/model " + model + (effort ? " --reasoning=" + effort : "");
      await writeFile(input, "\x1b[200~" + value + "\x1b[201~", {mode: 0o600});
      await command("screen", [...pre, "-X", "readreg", "M", input]);
      try { await command("screen", [...pre, "-X", "paste", "M"]); }
      finally { await command("screen", [...pre, "-X", "register", "M", ""]); }
      await delay(300);
      await command("screen", [...pre, "-X", "stuff", "\r"]);
      if (live.harness !== "codex") {
        await confirmClaudeModel(live, context, model, start);
        if (saved) await restoreClaudeDefault(settings, saved, model);
        return {model};
      }
      for (let i = 0; i < 20; i++) {
        await delay(250);
        const {viewport} = await readScreenViewport(sameScreen(binding), context.tempDir);
        const state = codexFooterModel(viewport);
        if (state.model?.toLowerCase() === choice.label.toLowerCase() && (!effort || state.effort === effort))
          return {model: state.model, effort: state.effort};
        // A terminal started before a Codex update keeps the model catalog of its old build.
        if (viewport.includes("Model '" + model + "' is unavailable"))
          throw new Error("This terminal runs an older Codex build without " + choice.label +
            ". Restart it with `scodex restart " + live.id.slice(live.id.indexOf(".") + 1) + "`; the conversation is kept.");
      }
      throw new Error("Codex did not confirm the model change. Check the terminal.");
    } finally {
      for (const f of [path, input]) if (existsSync(f)) await unlink(f);
      await rmdir(dir).catch(() => {});
    }
  } finally { await release(); }
}

export async function changeMode(binding, text, context) {
  const cmd = parseModeCommand(text);
  if (!cmd) throw new Error("Unknown screen mode command.");
  const release = await lockTurn(context.dataDir, binding.session);
  try {
    const live = sameScreen(binding);
    if (live.harness !== "codex") throw new Error("Planning, goals and compaction are available only in Codex screens.");
    const read = async () => {
      const target = sameScreen(live);
      const [{state}, goals] = await Promise.all([readScreenState(target, context.tempDir), readGoals([target])]);
      return {...state, goal:goals.get(target.session)};
    };
    const before = await read();
    const matches = state => {
      switch (cmd.action) {
        case "plan-on": return state.planning;
        case "plan-off": return !state.planning;
        case "goal-clear": return state.goal === "none";
        case "goal-pause": return state.goal === "paused";
        case "goal-resume":
        case "goal-start": return state.goal === "active";
      }
    };
    if (cmd.action.startsWith("goal-") && before.goal === "unavailable") throw new Error("Codex goal status is unavailable.");
    const notice = modeChangeNotice(cmd.action, before);
    if (notice) return {...before, notice};
    if (cmd.action === "status" || matches(before)) return before;
    if (live.shared) await verifyFocusedSession(live, context.tempDir, async () => true);
    const dir = await mkdtemp(join(context.tempDir, "mode-"));
    const path = join(dir, "viewport"), input = join(dir, "command");
    try {
      const pre = ["-S", live.id, "-p", live.window];
      await command("screen", [...pre,"-X","hardcopy",path]);
      const info = await queryScreen([...pre, "-Q", "info"]);
      if (!emptyComposer(await readFile(path,"utf8"),info))
        throw new Error("Finish the open form or terminal draft before changing modes.");
      if (cmd.action === "compact" && await codexWindowStatus(live) !== "Ready")
        throw new Error("Compact now is available when the terminal is idle.");
      const target = sameScreen(binding);
      if (target.id !== live.id || target.pid !== live.pid || target.window !== live.window || target.shared !== live.shared)
        throw new Error("The screen changed. Retry the mode command.");
      if (cmd.action === "plan-off") await command("screen",[...pre,"-X","stuff","\x1b[Z"]);
      else {
        const value = cmd.action === "compact" ? "/compact" : cmd.action === "plan-on" ? "/plan" : "/goal " + (cmd.objective ?? cmd.action.slice(5));
        await writeFile(input, "\x1b[200~" + value + "\x1b[201~\r", {mode:0o600});
        await command("screen",[...pre,"-X","readreg","M",input]);
        try { await command("screen",[...pre,"-X","paste","M"]); }
        finally { await command("screen",[...pre,"-X","register","M",""]); }
      }
    } finally {
      for (const f of [path,input]) if (existsSync(f)) await unlink(f);
      await rmdir(dir);
    }
    if (cmd.action === "compact") {
      // Report only what Codex displays. Discovery follows long or delayed compactions.
      await delay(450);
      return read();
    }
    for (let i=0; i<35; i++) {
      await delay(150);
      const after = await read();
      if (matches(after)) return after;
    }
    throw new Error("Codex did not confirm the requested mode change.");
  } finally { release(); }
}

// GNU Screen hardcopy represents the Codex input chevron as ":" on some terminals.
function composerState(viewport, info) {
  const cursor = /^\((\d+),(\d+)\)\//.exec(info);
  if (!cursor) return "unknown";
  const row = windowLines(viewport)[Number(cursor[2]) - 1] ?? "";
  const prompt = /^(\s*[›:>❯]\s+)(\S.*)$/u.exec(row);
  if (!prompt) return "unknown";
  if (/^Ask Codex(?: to do anything)?$/u.test(prompt[2]))
    return Number(cursor[1]) === prompt[1].length + 1 ? "empty" : "unknown";
  return "draft";
}

export function emptyComposer(viewport, info) {
  return composerState(viewport, info) === "empty";
}

// An existing thread can accept a durable submission through the Codex queue
// without focusing its terminal or touching a draft. The client ID comes back
// in the transcript even if the previous turn runs longer than the BB request.
async function queueInput(live, text, reason) {
  if (!live.transcript) throw new Error("Codex has not saved this new thread yet. Its first message requires an empty terminal editor.");
  const {exe, home, cwd} = codexRuntime(live);
  const child = spawn(exe, ["app-server", "--listen", "stdio://"], {
    cwd, env: {...process.env, ...(home && {CODEX_HOME: home})},
    stdio: ["pipe", "pipe", "ignore"], timeout: 8000, killSignal: "SIGKILL",
  });
  const lines = createInterface({input: child.stdout});
  const send = message => child.stdin.write(JSON.stringify(message) + "\n");
  const queuedId = randomUUID();
  try {
    await new Promise((resolve, reject) => { child.once("error", reject); child.once("spawn", resolve); });
    // EPIPE also closes stdout, ending the response loop below.
    child.stdin.on("error", () => {});
    send({id: 1, method: "initialize", params: {clientInfo: {name: "bb-screen", version: "1"}, capabilities: {experimentalApi: true}}});
    for await (const line of lines) {
      const response = JSON.parse(line);
      if (response.id !== 1 && response.id !== 2) continue;
      if (response.error) throw new Error("Codex queue rejected the request: " + response.error.message);
      if (response.id === 2) {
        if (response.result?.queuedSubmission?.clientUserMessageId !== queuedId)
          throw new Error("Codex returned an unexpected queue receipt");
        return {queuedId, reason};
      }
      send({method: "initialized"});
      send({id: 2, method: "thread/queue/add", params: {threadId: live.session, clientUserMessageId: queuedId,
        input: [{type: "text", text, text_elements: []}]}});
    }
    throw new Error("Codex closed the queue connection before confirming the submission");
  } finally {
    lines.close();
    child.stdin.end();
    child.kill();
  }
}

export function screenPaste(text, submit) {
  // GNU Screen's readreg turns two adjacent LFs into one CRLF. Supply one
  // complete CRLF per newline so Codex receives every paragraph break.
  const content = text.replaceAll("\n", "\r\n");
  // Commit a trailing skill token before Enter so the completion menu closes.
  const delimiter = /(?:^|\s)\$[\w-]+$/u.test(text) ? " " : "";
  return "\x1b[200~" + content + delimiter + "\x1b[201~" + (submit ? "\r" : "");
}

export async function sendInput(binding, text, tempDir, steer) {
  if (isTerminalSlashCommand(text))
    throw new Error("sagent supports /plan, /goal, /compact, /recap and /import. Use Control sagent for other terminal commands.");
  if (/[\x00-\x08\x0b-\x1f\x7f]/u.test(text)) {
    throw new Error("Send a plain text message without terminal commands or control characters");
  }
  const tmp = await mkdtemp(join(tempDir, "paste-"));
  const input = join(tmp, "input");
  let pasteAttempted = false;
  try {
    const live = await waitForScreenBinding(binding);
    const prefix = ["-S", live.id, "-p", live.window, "-X"];
    if (live.harness !== "codex") {
      // Claude and Grok accept a message during a running turn and deliver it
      // themselves. Paste and submit separately so the TUI closes its paste first.
      await writeFile(input, screenPaste(text, false), {mode: 0o600});
      const offset = live.transcript ? (await stat(live.transcript)).size : 0;
      await command("screen", [...prefix, "readreg", "B", input]);
      try {
        const paste = async () => {
          pasteAttempted = true;
          await command("screen", [...prefix, "paste", "B"]);
          await delay(300);
          await key(binding, "\r");
        };
        if (steer) {
          if (!await steer.stillActive()) throw new ScreenTurnEnded();
          await steer.dispatch(offset, text, paste);
        } else await paste();
      } finally {
        await command("screen", [...prefix, "register", "B", ""]);
      }
      return {offset};
    }
    const reason = await composerWaitReason(live, tempDir);
    if (reason) return await queueInput(sameScreen(binding), text, reason);
    // Shared terminals require one paste including Enter: a later key() cannot
    // address a verified shared conversation. Measure the receipt offset first.
    const submitWithPaste = !!steer || live.shared;
    await writeFile(input, screenPaste(text, submitWithPaste), {mode: 0o600});
    const target = sameScreen(binding);
    if (target.shared !== live.shared || target.pid !== live.pid || target.window !== live.window || target.id !== live.id)
      return await queueInput(target, text, "The terminal changed before submission.");
    if (target.shared) {
      // Subagents hold writer locks in the same TUI. Confirm which conversation
      // receives keyboard input before committing the paste to this turn.
      try {
        if (!await verifyFocusedSession(target, tempDir, steer?.stillActive)) throw new ScreenTurnEnded();
      } catch (error) {
        if (!(error instanceof ScreenFocusUnavailable)) throw error;
        return await queueInput(sameScreen(binding), text, error.message);
      }
      const fresh = sameScreen(binding);
      if (fresh.id !== target.id || fresh.pid !== target.pid || fresh.window !== target.window)
        return await queueInput(fresh, text, "The terminal changed during the focus check.");
      const reason = await composerWaitReason(fresh, tempDir);
      if (reason) return await queueInput(fresh, text, reason);
    }
    await command("screen", [...prefix, "readreg", "B", input]);
    try {
      if (steer) {
        if (!await steer.stillActive()) throw new ScreenTurnEnded();
        // The TUI can write its acknowledgement as soon as it receives Enter.
        const offset = (await stat(target.transcript)).size;
        await steer.dispatch(offset, text, () => {
          pasteAttempted = true;
          return command("screen", [...prefix, "paste", "B"]);
        });
        return {offset};
      }
      const offset = submitWithPaste && target.transcript ? (await stat(target.transcript)).size : 0;
      pasteAttempted = true;
      await command("screen", [...prefix, "paste", "B"]);
      if (submitWithPaste) return {offset};
    } finally {
      await command("screen", [...prefix, "register", "B", ""]);
    }
    await delay(300);
    const transcript = sameScreen(binding).transcript;
    const offset = transcript ? (await stat(transcript)).size : 0;
    await key(binding, "\r");
    return {offset};
  } catch (error) {
    if (!pasteAttempted && (error instanceof ScreenExited || error instanceof ScreenIdentityPending))
      throw new Error(registrationBeforeInput, {cause:error});
    throw error;
  } finally {
    if (existsSync(input)) await unlink(input);
    await rmdir(tmp);
  }
}

// flock releases automatically when the bridge dies or closes the child's stdin.
export async function lockTurn(dataDir, session) {
  const path = join(dataDir, session + ".lock");
  if (mac) {
    const release = await macLock(path, performance.now() + 4000);
    if (!release) throw new Error("Another sagent turn is using this terminal");
    return release;
  }
  const child = spawn("flock", ["-w", "4", path, "sh", "-c", "echo ready; cat >/dev/null"],
    {stdio: ["pipe", "pipe", "ignore"]});
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", () => reject(new Error("Another sagent turn is using this terminal")));
    child.stdout.once("data", resolve);
  });
  return () => child.stdin.end();
}
