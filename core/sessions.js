import {closeSync, existsSync, fstatSync, globSync, mkdirSync, openSync, readFileSync,
  readSync, renameSync, statSync, writeFileSync} from "node:fs";
import {basename, dirname, join} from "node:path";
import {homedir} from "node:os";
import {randomUUID} from "node:crypto";
import {externalMessage, harnesses} from "./harness.js";
import {resolveScreen} from "./screens.js";

const home = homedir();
const registry = join(home, ".sagent", "screens");
export const snapshots = join(home, ".sagent", "resume");
export const networkArgs = ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true"];
export const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export function checkName(name) {
  if (!name || !/^[\w.-]+$/.test(name) || name.startsWith("-") || name === "." || name === "..")
    throw new Error("Invalid screen name");
  return name;
}
export function harnessFor(profile) {
  for (const [name, h] of Object.entries(harnesses)) if (h.profile.test(profile)) return name;
  throw new Error("Invalid agent profile");
}

function read(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
}
export function registration(name, id) {
  const record = read(join(registry, checkName(name) + ".json"));
  if (record && record.screen_pid === parseInt(id,10)) return record;
}
export function moveRegistration(from, to, id) {
  if (!registration(from, id)) return;
  renameSync(join(registry, from + ".json"), join(registry, checkName(to) + ".json"));
}
export function snapshot(name) {
  return read(join(snapshots, checkName(name) + ".json"));
}
export function save(record) {
  mkdirSync(snapshots, {recursive:true, mode:0o700});
  const temp = join(snapshots, randomUUID()+".tmp");
  writeFileSync(temp, JSON.stringify(record,null,2)+"\n", {mode:0o600, flag:"wx"});
  renameSync(temp, join(snapshots,checkName(record.name)+".json"));
}

function config(harness) {
  if (harness === "claude") return process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  if (harness === "grok") return process.env.GROK_HOME || join(home, ".grok");
  return process.env.CODEX_HOME || join(home, ".codex");
}
function files(harness, dir, id) {
  const [base, pattern] = {
    codex:[dir ?? config("codex"), "sessions/*/*/*/rollout-*-"+id+".jsonl"],
    claude:[dir, "projects/*/"+id+".jsonl"],
    grok:[dir, "sessions/*/"+id],
  }[harness];
  if (!existsSync(base)) return [];
  return globSync(pattern,{cwd:base}).map(file=>join(base,file));
}
export function transcript(harness, dir, id) {
  if (!uuid.test(id)) throw new Error("Invalid session UUID");
  const matches = files(harness, dir, id);
  if (matches.length !== 1) throw new Error("Expected one transcript for " + id + ", found " + matches.length);
  return harness === "grok" ? join(matches[0],"updates.jsonl") : matches[0];
}

// Keep memory bounded by a block and the longest line even with large Codex rollouts.
function* backwards(path) {
  const fd = openSync(path,"r");
  try {
    let end = fstatSync(fd).size, rest = Buffer.alloc(0);
    while (end) {
      const start = Math.max(0,end-262144);
      const block = Buffer.alloc(end-start);
      if (readSync(fd,block,0,block.length,start) !== block.length) throw new Error("History changed while reading");
      const data = Buffer.concat([block,rest]);
      let pos = data.length;
      while (pos) {
        const nl = data.lastIndexOf(10,pos-1);
        if (nl < 0 && start) break;
        if (pos > nl+1) yield data.toString("utf8",nl+1,pos);
        pos = Math.max(0,nl);
      }
      rest = data.subarray(0,pos);
      end = start;
    }
  } finally { closeSync(fd); }
}

function* rows(path) {
  for (const line of backwards(path)) {
    try { yield JSON.parse(line); }
    catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  }
}

function* recent(harness) {
  if (harness === "codex") {
    const path = join(process.env.CODEX_HOME || join(home,".codex"),"history.jsonl");
    if (!existsSync(path)) return;
    const seen = new Set();
    for (const row of rows(path)) {
      if (!row.session_id || seen.has(row.session_id) || row.text?.startsWith("The following is the Codex agent history")) continue;
      seen.add(row.session_id);
      yield [row.session_id,new Date(row.ts*1000).toISOString(),row.text];
    }
    return;
  }
  const paths = files(harness, config(harness), "*").map(p=>harness==="grok" ? join(p,"updates.jsonl") : p)
    .filter(existsSync).map(path=>({path,time:statSync(path).mtimeMs})).sort((a,b)=>b.time-a.time);
  for (const {path} of paths) {
    for (const row of rows(path)) {
      const message = externalMessage(row);
      if (message?.role !== "user" || message.text.startsWith("<")) continue;
      if (harness === "claude" && row.userType !== "external") continue;
      yield harness === "claude" ? [basename(path,".jsonl"), row.timestamp, message.text] :
        [basename(dirname(path)), new Date(row.timestamp*1000).toISOString(), message.text];
      break;
    }
  }
}
export function history(harness) {
  const label = harnesses[harness].name;
  console.log("Recent "+label+" sessions:");
  let count = 0;
  for (const [id, stamp, text] of recent(harness)) {
    if (!count) console.log("COMMAND_TIME      SESSION_ID                            LAST_MESSAGE");
    console.log(stamp.slice(0,16).replace("T"," ")+"  "+id+"  "+text.replace(/[\t\r\n]+/g," ").slice(0,184));
    if (++count === 10) break;
  }
  if (!count) console.log("No "+label+" sessions.");
}

export function running(profile, name, screenId, explicit) {
  const harness = harnessFor(profile);
  const record = registration(name,screenId);
  if (!record || record.profile !== profile || record.harness !== harness)
    throw new Error("No matching launcher for "+name);
  const live = resolveScreen(screenId);
  if (explicit && live.session !== explicit) throw new Error("The requested UUID differs from the active session");
  const dir = record.config_dir ?? config(harness);
  const log = live.transcript ?? transcript(harness,dir,live.session);
  const previous = snapshot(name);
  const same = previous?.agent_pid === live.pid && previous.session_id === live.session && previous.profile === profile;
  const settings = record.agent_pid ? record : same ? previous : launchOptions(live.pid);
  return {name,profile,harness,screen_id:screenId,agent_pid:live.pid,session_id:live.session,
    cwd:record.cwd, config_dir:dir, transcript:log, model_args:settings.model_args,
    workspace_network:settings.workspace_network, full_access:settings.full_access};
}

// Linux terminals already running at upgrade time have no launch options in their registry.
function launchOptions(pid) {
  if (process.platform !== "linux") throw new Error("The terminal has no recorded launch options");
  const args = readFileSync("/proc/"+pid+"/cmdline","utf8").split("\0");
  if (args.includes("--")) args.length = args.indexOf("--");
  const index = Math.max(args.lastIndexOf("-m"),args.lastIndexOf("--model"));
  return {model_args:index < 0 ? [] : ["--model",args[index+1]],
    workspace_network:args.includes(networkArgs.at(-1)),
    full_access:args.some(a=>["--dangerously-bypass-approvals-and-sandbox","--always-approve"].includes(a))};
}

export function savedById(profile, id, name, active, nextName) {
  const harness = harnessFor(profile);
  const matches = existsSync(snapshots) ? globSync("*.json",{cwd:snapshots}).map(f=>read(join(snapshots,f)))
    .filter(s=>s?.session_id === id && s.profile === profile) : [];
  for (const saved of matches) {
    if (!active.has(saved.name)) continue;
    const row = active.get(saved.name);
    if (!row) throw new Error("Ambiguous Screen name: "+saved.name);
    if (saved.screen_id !== row.id) continue;
    if (name && name !== saved.name) throw new Error("Session already running in "+saved.name);
    return saved;
  }
  const previous = matches.find(s=>s.name === name) ?? matches.find(s=>!active.has(s.name));
  const dir = previous?.config_dir ?? config(harness);
  const log = transcript(harness,dir,id);
  let cwd = previous?.cwd, full = previous?.full_access;
  if (harness === "grok") cwd ??= decodeURIComponent(basename(dirname(dirname(log))));
  if (harness !== "codex") full ??= false;
  if (!cwd || full === undefined) {
    for (const row of rows(log)) {
      if (harness === "codex") {
        if (row.type === "session_meta") cwd ??= row.payload.cwd;
        if (row.type === "turn_context") full ??= row.payload.sandbox_policy?.type === "danger-full-access";
      } else cwd ??= row.cwd;
      if (cwd && full !== undefined) break;
    }
  }
  if (!cwd) throw new Error("No working directory recorded for "+id);
  return {name:name ?? previous?.name ?? nextName(), profile,harness,session_id:id,cwd,config_dir:dir,
    transcript:log,model_args:previous?.model_args ?? [],workspace_network:previous?.workspace_network ?? false,
    full_access:full === true};
}
