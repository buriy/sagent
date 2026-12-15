// Launcher process and terminal record: a real GNU Screen in a private SCREENDIR runs each
// launcher with a stub agent; record fields, ownership, cleanup, exit status and signals.
import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync, spawn, spawnSync} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {removeRecord, screenWindow, writeRecord} from "../core/launcher.js";
import {fixture, launchers, repoBin} from "./stubs.js";

async function until(probe, what, ms = 10000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await delay(100);
  }
}

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch {} };

for (const [launcher, profile, cli] of launchers) {
  test(`${launcher} registers its Screen window and removes the record on exit`, async () => {
    const h = fixture({dirs: ["path", "home-bin"]});
    const screenDir = mkdtempSync(join(tmpdir(), "sagent-screens-"));
    const name = "t-" + cli + "-" + process.pid;
    try {
      const env = {...h.env, SCREENDIR: screenDir, TERM: "xterm-256color", AIMOS_WORKDIR: h.work, STUB_WAIT: "1",
        BB_SCREEN_OWNER: name + "/thr_owner", ...(cli === "codex" && {SCREEN_FULL_ACCESS: "1"})};
      const args = cli === "codex" ? ["--sandbox", "workspace-write", "-c", "sandbox_workspace_write.network_access=true", "--model", "x1"] : ["-m", "x2"];
      execFileSync("screen", ["-dmS", name, join(repoBin, launcher), profile, ...args], {env});
      const file = join(h.dir, ".sagent/screens", name + ".json");
      const record = await until(() => {
        const entry = readJson(file);
        return entry?.agent_pid && entry;
      }, "the child PID in the terminal record");
      const sty = readdirSync(screenDir).find(s => s.endsWith("." + name));
      assert.equal(record.harness, cli);
      assert.equal(record.profile, profile);
      assert.equal(record.cwd, h.work);
      assert.equal(record.screen_pid, Number(sty.split(".")[0]));
      assert.equal(record.window, "0");
      assert.equal(record.owner_thread_id, "thr_owner");
      assert.ok(record.launcher_pid > 0 && record.agent_pid > 0 && record.agent_pid !== record.launcher_pid);
      assert.match(record.started_at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.deepEqual(record.model_args, ["--model", cli === "codex" ? "x1" : "x2"]);
      assert.equal(record.workspace_network, cli === "codex");
      assert.equal(record.full_access, cli !== "grok");
      assert.equal(record.config_dir, join(h.dir, "." + cli));
      if (cli === "codex") assert.equal(record.sessions_root, join(h.dir, ".codex/sessions"));
      else {
        assert.match(record.session_id, /^[0-9a-f-]{36}$/);
        assert.ok(record.transcript.endsWith(record.session_id + (cli === "claude" ? ".jsonl" : "/updates.jsonl")));
      }
      assert.ok(!JSON.stringify(record).includes('"k"') && !/KEY|TOKEN/.test(JSON.stringify(record)));
      // The agent learns its window, so a launcher run by its tools does not take the record over.
      const agentEnv = await until(() => readJson(join(h.dir, "env." + cli)), "the agent environment");
      assert.equal(agentEnv.SAGENT_SCREEN_WINDOW, sty + "#0");
      assert.equal(agentEnv.SCREEN_FULL_ACCESS, undefined);
      writeFileSync(join(h.dir, "stop"), "");
      await until(() => !existsSync(file), "the record removal");
    } finally {
      writeFileSync(join(h.dir, "stop"), "");
      await until(() => !readdirSync(screenDir).length, "the terminal exit");
      rmSync(screenDir, {recursive: true, force: true});
      h.done();
    }
  });
}

test("a launcher in the agent's own window, or without a terminal, is not the owner", () => {
  const env = {STY: "123.box", WINDOW: "2", BB_SCREEN_OWNER: "box/thr_1"};
  assert.deepEqual(screenWindow(env, true), {sty: "123.box", window: "2", name: "box", pid: 123, ownerThreadId: "thr_1"});
  assert.equal(screenWindow({...env, SAGENT_SCREEN_WINDOW: "123.box#2"}, true), undefined);
  assert.equal(screenWindow({...env, SAGENT_SCREEN_WINDOW: "99.other#0"}, true)?.name, "box");
  assert.equal(screenWindow(env, false), undefined);
  assert.equal(screenWindow({...env, BB_SCREEN_OWNER: "boxx/thr_1"}, true).ownerThreadId, null);
});

test("records: a live owner keeps its record, a rename is followed on removal", () => {
  const dir = mkdtempSync(join(tmpdir(), "sagent-records-"));
  try {
    const mine = {harness: "codex", profile: "scodex", screen_name: "box", screen_pid: process.pid, launcher_pid: 999999999};
    assert.equal(writeRecord(dir, {...mine, launcher_pid: process.pid}), true);
    assert.equal(writeRecord(dir, mine), false, "the live first launcher keeps the record");
    writeFileSync(join(dir, "box.json"), JSON.stringify({harness: "claude", profile: "sclaude", screen_pid: process.pid}));
    assert.equal(writeRecord(dir, mine), true, "a record of the former sclaude launcher is replaced as before");
    execFileSync("mv", [join(dir, "box.json"), join(dir, "renamed.json")]);
    removeRecord(dir, 999999999, process.pid, "box");
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test("a terminal record that cannot be written stops the launch", async () => {
  const h = fixture({dirs: ["path", "home-bin"]});
  const screenDir = mkdtempSync(join(tmpdir(), "sagent-screens-"));
  const name = "t-norecord-" + process.pid;
  try {
    mkdirSync(join(h.dir, ".sagent"));
    writeFileSync(join(h.dir, ".sagent/screens"), "not a directory");
    const env = {...h.env, SCREENDIR: screenDir, TERM: "xterm-256color", AIMOS_WORKDIR: h.work};
    execFileSync("screen", ["-dmS", name, "sh", "-c", `"${join(repoBin, "scodex-cli")}" scodex 2>"$HOME/err"; echo $? >"$HOME/status"`], {env});
    const status = await until(() => existsSync(join(h.dir, "status")) && readFileSync(join(h.dir, "status"), "utf8").trim(), "the launcher exit");
    assert.equal(status, "1");
    assert.match(readFileSync(join(h.dir, "err"), "utf8"), /terminal record not written/);
    assert.ok(!existsSync(join(h.dir, "args.codex")), "the agent did not start");
  } finally {
    await until(() => !readdirSync(screenDir).length, "the terminal exit");
    rmSync(screenDir, {recursive: true, force: true});
    h.done();
  }
});

test("exit status and signals reach the caller", async () => {
  const h = fixture();
  try {
    const env = {...h.env, AIMOS_WORKDIR: h.work};
    assert.equal(spawnSync(join(repoBin, "sclaude-cli"), ["sclaude"], {env: {...env, STUB_EXIT: "3"}}).status, 3);
    const child = spawn(join(repoBin, "sgrok-cli"), ["sgrok"], {env: {...env, STUB_WAIT: "1"}, stdio: "ignore"});
    await until(() => existsSync(join(h.dir, "env.grok")), "the agent start");
    child.kill("SIGTERM");
    const [code, signal] = await new Promise(r => child.once("exit", (...a) => r(a)));
    assert.equal(code, null);
    assert.equal(signal, "SIGTERM");
  } finally { h.done(); }
});
