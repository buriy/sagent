import {checkScreen} from "./darwin.js";
import {spawn, spawnSync} from "node:child_process";
import {constants, hostname, tmpdir} from "node:os";
import {closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {once} from "node:events";
import {harnesses, bbScreenName} from "./harness.js";
import {checkName, harnessFor, history, moveRegistration, networkArgs, registration, running,
  save, savedById, snapshot, snapshots, transcript, uuid} from "./sessions.js";

const bin = fileURLToPath(new URL("../bin",import.meta.url));
const self = join(bin,"sagent");
const screenEnv = {...process.env, TERM:"xterm-256color"};
const host = hostname().split(".")[0];

// Screen scans up to the descriptor limit. Only the Linux Screen client needs a cap.
export function screenCommands(limit) {
  const cap = process.platform === "linux" && limit > 65536;
  return {screen:cap ? ["prlimit","--nofile=65536:","--","screen"] : ["screen"],
    window:cap ? ["prlimit","--nofile="+limit+":","--",self] : [self]};
}
function commands() {
  if (process.platform === "darwin") checkScreen();
  return screenCommands(process.platform === "linux" ? process.report.getReport().userLimits.open_files.soft : undefined);
}
function screen(args, {env=screenEnv, interactive=false, listing=false}={}) {
  const [prog,...prefix] = commands().screen;
  const r = spawnSync(prog,[...prefix,...args],{env,stdio:listing ? "pipe" : "inherit",
    encoding:"utf8",timeout:interactive ? undefined : 10000});
  if (r.error) throw r.error;
  if (listing && r.status === 1 && /No Sockets found/.test(r.stdout)) return "";
  if (r.status !== 0 && !interactive) throw new Error("Screen failed: "+(r.stderr || r.stdout || r.status));
  return listing ? r.stdout : r.status ?? 128+constants.signals[r.signal];
}
function screens() {
  const result = new Map();
  const text = screen(["-ls"], {listing:true,env:{...screenEnv,LC_ALL:"C"}});
  for (const line of text.split("\n")) {
    const m = /^\s*(\d+\.([\w.-]+))\s+/.exec(line);
    if (!m || line.includes("(Dead")) continue;
    result.set(m[2],result.has(m[2]) ? null : {id:m[1],line});
  }
  return result;
}
function nextName() {
  const names = screens();
  let i=1;
  while (names.has("C"+i)) i++;
  return "C"+i;
}
function lookup(name) {
  const row = screens().get(checkName(name));
  if (row === null) throw new Error("Ambiguous Screen name: "+name);
  if (!row) throw new Error("Screen "+name+" is not running");
  return row.id;
}
function title(name,profile) {
  return profile && harnessFor(profile) !== "codex" ? name+": "+profile+" | "+host : name;
}
function attach(id, profile, name) {
  const claude = harnessFor(profile)==="claude";
  if (claude) screen(["-S",id,"-p","0","-X","hstatus",title(name,profile)]);
  screen(["-S",id,"-X","hardstatus","string",claude?"%h":"%S | %H | %h"]);
  process.exitCode = screen(["-U","-x",id],{interactive:true});
}
export function rename(from, to, profile) {
  const id = lookup(from);
  if (screens().has(checkName(to))) throw new Error("Screen "+to+" already exists");
  const owner = registration(from,id)?.profile ?? profile;
  screen(["-S",id,"-X","sessionname",to]);
  const nextId = parseInt(id,10)+"."+to;
  if (lookup(to)!==nextId) throw new Error("Screen changed during rename");
  moveRegistration(from,to,id);
  screen(["-S",nextId,"-X","title",title(to,owner)]);
  console.log("Renamed "+from+" to "+to);
}

async function nameWhenReady(profile,name) {
  const id = lookup(name);
  while (screens().get(name)?.id === id) {
    let record;
    try { record = running(profile,name,id); }
    catch (e) {
      if (!/No matching launcher|No live Codex|no open conversation writer lock|Expected one transcript/.test(e.message)) throw e;
      await delay(1000);
      continue;
    }
    save(record);
    const {GoalConnection} = await import("./goals.js");
    const client = new GoalConnection("codex",record.config_dir);
    const timer = setTimeout(()=>client.close(true),15000);
    try { await client.request("thread/name/set",{threadId:record.session_id,name}); }
    finally { clearTimeout(timer); client.close(); }
    return;
  }
}
async function windowRun(profile, harness, [cli,status,...args]) {
  const name = checkName(process.env.STY?.split(".").slice(1).join("."));
  if (!cli || status === undefined) throw new Error("Missing launcher or status path");
  delete screenEnv.NO_COLOR;
  let worker;
  if (harness === "claude") screenEnv.CLAUDE_CODE_DISABLE_TERMINAL_TITLE="1";
  screen(["-X","hardstatus","string",harness==="claude" ? "%h" : "%S | %H | %h"]);
  process.stdout.write("\x1b]0;"+(harness==="claude"?title(name,profile):"starting")+"\x07");
  if (harness === "codex") {
    mkdirSync(snapshots,{recursive:true,mode:0o700});
    const fd = openSync(join(snapshots,name+".name.log"),"w",0o600);
    worker = spawn(self,["--profile",profile,"name",name],{stdio:["ignore",fd,fd]});
    closeSync(fd);
  }
  process.on("SIGINT",()=>{});
  process.on("SIGQUIT",()=>{});
  try {
    const child = spawn(cli,[profile,...args],{stdio:"inherit",env:screenEnv});
    const [code,signal] = await once(child,"exit");
    process.exitCode = code ?? 128+constants.signals[signal];
    if (status && existsSync(status)) writeFileSync(status,process.exitCode+"\n",{flag:"r+"});
  } finally { if (worker && worker.exitCode===null) worker.kill(); }
}

function launch(profile,name,args,record) {
  checkName(name);
  const harness = harnessFor(profile);
  const status = record ? "" : join(tmpdir(),"sagent-"+randomUUID());
  const env = {...screenEnv};
  delete env.SCREEN_FULL_ACCESS;
  if (record) {
    delete env.STY;
    delete env.WINDOW;
    env.AIMOS_WORKDIR = record.cwd;
    if (record.full_access) env.SCREEN_FULL_ACCESS="1";
    if (harness==="codex" && record.config_dir) env.CODEX_HOME=record.config_dir;
    if (harness==="claude") env.CLAUDE_CONFIG_DIR=record.config_dir;
    if (harness==="grok") env.GROK_HOME=record.config_dir;
  } else closeSync(openSync(status,"wx",0o600));
  try {
    const code = screen(["-U",record?"-dmS":"-S",name,"-T","xterm-256color","-t",title(name,profile),
      ...commands().window,"--profile",profile,"--screen-run",join(bin,harnesses[harness].launcher),status,...args],
      {env,interactive:!record});
    if (status) {
      const result = readFileSync(status,"utf8").trim();
      process.exitCode = result ? Number(result) : code;
    }
  } finally { if (status) unlinkSync(status); }
}

async function stop(record) {
  const {name,profile,screen_id:id,agent_pid:pid,session_id:session} = record;
  if (process.env.STY?.split(".")[0] === id.split(".")[0]) throw new Error("Cannot stop the current terminal");
  save(record);
  const confirmed = running(profile,name,lookup(name),session);
  if (confirmed.agent_pid !== pid || confirmed.screen_id !== id) throw new Error("Terminal changed before stop");
  process.kill(pid,"SIGTERM");
  for (let n=0;n<75;n++) {
    await delay(200);
    const row = screens().get(name);
    if (row === undefined) return console.log("Stopped "+name+"; saved session "+session);
    if (row?.id !== id) throw new Error("Screen changed during stop");
  }
  throw new Error("Terminal still open after 15 seconds; no force-kill performed");
}
async function resume(record,network,interactive) {
  const {name,profile,harness,session_id:id,cwd} = record;
  checkName(name);
  if (harnessFor(profile)!==harness || !uuid.test(id)) throw new Error("Invalid saved session");
  const active = screens().get(name);
  if (active === null) throw new Error("Ambiguous Screen name: "+name);
  if (active) {
    running(profile,name,active.id,id);
    console.log(name+" is already running "+id);
  } else {
    transcript(harness,record.config_dir,id);
    if (!statSync(cwd).isDirectory()) throw new Error("Invalid saved directory");
    const flags = network || record.workspace_network ? networkArgs : [];
    const select = harness==="codex" ? ["-c","check_for_update_on_startup=false","resume",id] : ["--resume",id];
    launch(profile,name,[...flags,...select,...record.model_args],record);
    const deadline = Date.now()+15000;
    let live;
    while (!live && Date.now()<deadline) {
      await delay(200);
      const screenId = screens().get(name)?.id;
      if (!screenId) continue;
      try { live=running(profile,name,screenId,id); }
      catch (e) {
        if (!/No matching launcher|No live |no open conversation writer lock|Expected one transcript|has not registered/.test(e.message)) throw e;
      }
    }
    if (!live) throw new Error("Resume not confirmed; saved session retained");
    save(live);
    console.log("Resumed "+name+" "+id);
  }
  if (interactive) attach(lookup(name),profile,name);
}
function help(profile) {
  const forms = [
    "<NAME> [<PROMPT> | <AGENT_ARGS>...]",
    "new [<PROMPT>]", "list", "history", "session <NAME> [<UUID>]",
    "stop <NAME>", "restart <NAME>", "rename <OLD_NAME> <NEW_NAME>",
    "resume [<SAVED_NAME> | <UUID> | <QUERY>]",
    "resume <NEW_NAME> <SAVED_NAME>", "resume <NEW_NAME> <UUID>", "resume <NEW_NAME> <QUERY>",
  ];
  if (profile.startsWith("scodex")) forms.push(
    "--network <NAME> [<PROMPT>]", "--network restart <NAME>", "--network resume <SAVED_NAME>",
  );
  console.log("Usage: "+forms.map(form=>profile+" "+form).join("\n       ")+
    "\nReplace <NAME> with your terminal name. Omit brackets. Example: "+profile+" stop DEMO");
}
export async function main(profile,args) {
  const harness = harnessFor(profile);
  const network = args[0]==="--network";
  if (network) args.shift();
  const [action,...rest] = args;
  const interactive = !!(process.stdin.isTTY && process.stdout.isTTY);
  if (network && (harness!=="codex" || !action || action.startsWith("-") ||
      ["new","list","s","sessions","session","stop","rename","history","name"].includes(action) ||
      (["restart","resume"].includes(action) && rest.length!==1) ||
      bbScreenName.test(["restart","resume"].includes(action)?rest[0]:action)))
    throw new Error("--network requires a named scodex session outside BB");
  if (action==="--screen-run") return windowRun(profile,harness,rest);
  if (action==="-h" || action==="--help") return help(profile);
  if (!action || ["list","sessions","s","history"].includes(action)) {
    if (rest.length) throw new Error("Unexpected arguments");
    if (action==="history") return history(harness);
    if (!action && harness==="grok") help(profile);
    console.log("Screen sessions:");
    for (const [name,row] of screens()) {
      if (row && registration(name,row.id)?.profile===profile) console.log(row.line);
    }
    if (!action && harness==="claude") history(harness);
    return;
  }
  if (action==="rename" && rest.length===2) return rename(...rest,profile);
  if (["stop","restart","name","session","rename"].includes(action)) {
    const [name,id] = rest;
    if (action==="rename" || (rest.length!==1 && !(action==="session" && rest.length===2 && uuid.test(id))))
      throw new Error("Invalid arguments for "+action);
    if (action==="name") return nameWhenReady(profile,name);
    const current = running(profile,name,lookup(name),id);
    if (action==="session") { save(current); return console.log(current.session_id); }
    await stop(current);
    if (action==="restart") await resume(current,network,false);
    return;
  }
  if (action==="resume") {
    if (rest.length>2) throw new Error("Expected resume [<NEW_NAME>] [<SAVED_NAME> | <UUID> | <QUERY>]");
    const name = rest.length===2 ? checkName(rest[0]) : undefined;
    const value = rest.at(-1);
    const saved = value && /^[\w.-]+$/.test(value) ? snapshot(value) : undefined;
    if (saved && (saved.profile!==profile || saved.name!==value)) throw new Error("Saved session belongs to another profile or screen");
    if (saved && !name) return resume(saved,network,interactive);
    if (saved || uuid.test(value)) {
      const record=savedById(profile,saved?.session_id ?? value,name,screens(),nextName);
      return resume(record,network,interactive);
    }
    if (network) throw new Error("Expected a saved session name or UUID");
    const target = name ?? nextName();
    if (screens().has(target)) throw new Error("Screen already exists");
    const query = value ? [value] : [];
    return launch(profile,target,harness==="codex" ? ["resume",...(value?query:["--all","--include-non-interactive"])] : ["--resume",...query]);
  }
  const name = action==="new" ? nextName() : checkName(action);
  const existing = screens().get(name);
  if (existing === null) throw new Error("Ambiguous Screen name: "+name);
  if (existing) {
    if (network) throw new Error("Use --network restart to change the network mode");
    return attach(existing.id,profile,name);
  }
  const input = network ? [...networkArgs,...(rest.length?["--",rest.join(" ")]:[])] :
    rest.length && !rest[0].startsWith("-") ? [rest.join(" ")] : rest;
  launch(profile,name,input);
}
