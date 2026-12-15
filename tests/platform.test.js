import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {readdirSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {macProcess, macClient, macFiles, macDescriptors, macLockBusy, soleWriter, supportsScreenQueries} from "../core/darwin.js";
import {command, lockTurn} from "../core/screens.js";
import {GoalConnection} from "../core/goals.js";

test("reject the old Apple Screen and recognize Homebrew GNU Screen", () => {
  assert.equal(supportsScreenQueries("Screen version 4.00.03 (FAU) 23-Oct-06"), false);
  assert.equal(supportsScreenQueries("Screen version 4.09.01 (GNU) 20-Aug-23"), true);
  assert.equal(supportsScreenQueries("Screen version 5.0.3 (GNU)"), true);
  assert.equal(supportsScreenQueries("unknown"), false);
});

const record = {screen_pid:20, agent_pid:22, launcher_pid:21, owner_thread_id:"owner", window:"3", config_dir:"/Users/test/.codex"};
const tree = `20 1 ?? screen-5.0.3
21 20 ttys001 node
22 21 ttys001 node
23 22 ttys001 codex
24 23 ttys001 codex
25 20 ttys002 codex`;

test("Darwin follows the registered launcher to the native writer, excluding nested tools", () => {
  assert.deepEqual(macProcess(record, "codex", tree),
    {pid:23, window:"3", ownerThreadId:"owner", tty:"/dev/ttys001", configDir:record.config_dir});
  assert.equal(macProcess({...record, agent_pid:23, launcher_pid:22}, "codex", tree).pid, 23);
  assert.equal(macProcess(record, "codex", tree + "\n26 22 ttys001 codex"), undefined);
  for (const change of [{window:undefined}, {agent_pid:25}, {launcher_pid:99}, {screen_pid:21}])
    assert.equal(macProcess({...record, ...change}, "codex", tree), undefined);
  assert.equal(macProcess(record, "codex", tree.replace("23 22 ttys001", "23 22 ttys002")), undefined);
  assert.equal(macProcess(record, "codex", tree.replace("21 20", "21 99")), undefined);
});

test("lsof preserves filenames and rejects inherited, replaced and ambiguous writer descriptors", () => {
  const name = "/Users/Agent Name/line\nbreak.lock";
  const output = "p23\0\nfcwd\0i111\0n/Users/Agent Name\0\nf15\0i222\0n" + name + "\0\n";
  const [cwd, lock] = macFiles(output);
  assert.equal(cwd.fd, "cwd");
  assert.deepEqual(lock, {pid:23, fd:"15", inode:"222", path:name});
  assert.ok(soleWriter(lock, [lock]));
  const inherited = macFiles(output + "p45\0\nf15\0i222\0n" + name + "\0\n");
  assert.equal(soleWriter(lock, inherited), false);
  for (const change of [{pid:44}, {fd:"14"}, {inode:"333"}, {path:"/other"}])
    assert.equal(soleWriter(lock, [{...lock,...change}]), false);
});

test("GNU Screen query, live PTY, and a lock released on terminal exit", async t => {
  assert.equal(typeof GoalConnection.prototype.request, "function");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "sagent-")));
  const info = join(dir, "agent.json"), path = join(dir, "writer.lock");
  const env = {...process.env, TERM:"xterm-256color", SCREENDIR:dir};
  delete env.STY;
  const name = "probe-" + process.pid;
  const target = ["-S", name, "-p", "0"];
  const module = new URL("../core/screens.js", import.meta.url).href;
  const agent = `
    import {lockTurn} from "${module}";
    import {writeFileSync} from "node:fs";
    const release = await lockTurn(process.env.SCREENDIR,"writer");
    process.stdout.write("\\x1b]0;Ready\\x07");
    writeFileSync(process.env.SCREENDIR+"/agent.json", JSON.stringify({
      screen_pid:Number(process.env.STY.split(".")[0]), window:process.env.WINDOW,
      agent_pid:process.pid, launcher_pid:process.ppid, config_dir:process.env.SCREENDIR
    }));
    setTimeout(release, 15000);
  `;
  const launch = 'require("node:child_process").spawn(process.execPath, ["--input-type=module","-e",process.argv[1]], {stdio:"inherit"})';
  const args = ["-U","-dmS",name,process.execPath,"-e",launch,agent];
  // The Linux test session only runs Node, even on hosts with a billion-fd limit.
  if (process.platform === "linux") await command("prlimit", ["--nofile=1024:", "--", "screen", ...args], {env});
  else await command("screen", args, {env});
  let active = true;
  const stop = () => command("screen", [...target,"-X","stuff","\x03"], {env});
  t.after(async () => {
    if (active) await stop();
    for (const file of [info,path]) if (existsSync(file)) unlinkSync(file);
    for (let n=0;n<100 && readdirSync(dir).length;n++) await delay(20);
    rmdirSync(dir);
  });
  const deadline = performance.now() + 5000;
  while (!existsSync(info) && performance.now() < deadline) await delay(25);
  const live = JSON.parse(readFileSync(info,"utf8"));
  assert.equal((await command("screen",[...target,"-Q","@echo","-p","%n:%h"],{env})).trim(),"0:Ready");
  if (process.platform === "darwin") {
    const client = macClient(live,"node");
    assert.equal(client.pid, live.agent_pid);
    assert.match(await command("/bin/stty",["-f",client.tty,"size"]), /^\d+ \d+/);
    const files = macFiles(execFileSync("/usr/sbin/lsof", ["-nP","-F0pfin","-p",String(client.pid)], {encoding:"utf8"}));
    assert.ok(macLockBusy(path,true));
    assert.ok(macDescriptors(files, file => file === path).has(path));
  }
  let entered = false;
  const next = lockTurn(dir,"writer").then(release => { entered = true; release(); });
  await delay(100);
  assert.equal(entered, false);
  await stop();
  active = false;
  await next;
  if (process.platform === "darwin") assert.equal(macLockBusy(path),false);
});
