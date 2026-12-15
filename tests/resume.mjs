// Live test. Use a directory already trusted by the selected agent.
import assert from "node:assert/strict";
import {execFileSync,spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {existsSync, mkdtempSync, readFileSync, rmdirSync, unlinkSync} from "node:fs";
import {homedir, tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {harnessFor, snapshots, uuid} from "../core/sessions.js";
import {harnesses} from "../core/harness.js";

const profile = process.argv[2];
const bin = resolve(process.env.SAGENT_BIN || join(homedir(),"bin"));
const command = join(bin,profile);
const launcher = join(bin,harnesses[harnessFor(profile)].launcher);
const cwd = process.cwd();
const sockets = mkdtempSync(join(tmpdir(),"probe-"));
const env = {...process.env,SCREENDIR:sockets,AIMOS_WORKDIR:cwd,TERM:"xterm-256color"};
delete env.STY;
delete env.WINDOW;
delete env.SCREEN_FULL_ACCESS;
const opts = {env,encoding:"utf8",timeout:40000,stdio:["ignore","pipe","pipe"]};
const run = (...args) => execFileSync(command,args,opts).trim();
const name = "probe-"+randomUUID().slice(0,12), next = name+"-2";
console.log("Starting",profile,name,"SCREENDIR="+sockets);
execFileSync("screen",["-dmS",name,command,"--screen-run",launcher,"","Reply with only the word PONG"],opts);
let id;
for (let i=0;i<60;i++) {
  await delay(2000);
  const r = spawnSync(command,["session",name],opts);
  if (r.status===0 && uuid.test(r.stdout.trim())) { id=r.stdout.trim(); break; }
}
assert.ok(id,"Inspect "+name+" for startup errors or a trust prompt");
const saved = n=>JSON.parse(readFileSync(join(snapshots,n+".json"),"utf8"));
const initial = saved(name);
function verify(n) {
  assert.equal(run("session",n),id);
  const record = saved(n);
  assert.equal(record.cwd,cwd);
  for (const key of ["profile","full_access","workspace_network","model_args","config_dir"])
    assert.deepEqual(record[key],initial[key],key);
}
verify(name);
run("restart",name);
verify(name);
run("stop",name);
for (const args of [[name],[id],[next,id]]) {
  const n = args.length===2 ? next : name;
  console.log(run("resume",...args));
  verify(n);
  assert.match(run("resume",id),/already running/);
  run("stop",n);
}
for (const n of [name,next]) for (const suffix of [".json",".name.log"]) {
  const path = join(snapshots,n+suffix);
  if (existsSync(path)) unlinkSync(path);
}
rmdirSync(sockets);
console.log("Verified",profile);
