// Launchers and the ACP profile list: the same key file, CLI lookup and permission flags.
// Runs bin/*-cli against stub agent CLIs in a temporary HOME; starts no real agent.
import test from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {existsSync, readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {availableProfiles} from "../core/profiles.js";
import {fixture, launchers, repoBin} from "./stubs.js";

function launch(h, env, launcher, profile, extra = {}, args = []) {
  const result = spawnSync(join(repoBin, launcher), [profile, ...args],
    {env: {...env, AIMOS_WORKDIR: h.work, ...extra}, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 10000});
  assert.equal(result.status, 0, result.stderr);
  const cli = launchers.find(l => l[0] === launcher)[2];
  return readFileSync(join(h.dir, "args." + cli), "utf8").trim().split("\n");
}

const check = (h, env, launcher, profile) =>
  spawnSync(join(repoBin, launcher), ["--check", profile], {env, encoding: "utf8"});

test("ACP offers profiles whose key and CLI on PATH are present", () => {
  const h = fixture();
  try {
    assert.deepEqual(availableProfiles(h.acp).map(p => p.value), ["codex", "claude", "grok"]);
  } finally { h.done(); }
});

test("ACP neither offers nor launches a CLI that is only outside PATH", () => {
  const h = fixture({dirs: ["home-bin", "nvm"]});
  try {
    assert.deepEqual(availableProfiles(h.acp), []);
    for (const [launcher, profile] of launchers) {
      const r = spawnSync(join(repoBin, launcher), [profile], {env: {...h.acp, AIMOS_WORKDIR: h.work}, encoding: "utf8"});
      assert.equal(r.status, 1);
      assert.match(r.stderr, /executable not found in PATH/);
    }
    for (const f of ["args.codex", "args.claude", "args.grok", ".sagent/acp/t/screens"]) assert.ok(!existsSync(join(h.dir, f)), f);
  } finally { h.done(); }
});

test("ACP launches the CLI from PATH, even when ~/bin has another", () => {
  const h = fixture({dirs: ["path", "home-bin"]});
  try {
    for (const [launcher, profile, cli] of launchers) assert.equal(launch(h, h.acp, launcher, profile)[0], join(h.places.path, cli));
  } finally { h.done(); }
});

test("outside ACP, profiles keep their previous CLI paths", () => {
  const h = fixture({dirs: ["path", "home-bin"]});
  try {
    assert.equal(launch(h, h.env, "scodex-cli", "scodex")[0], join(h.places[process.platform === "linux" ? "home-bin" : "path"], "codex"));
    assert.equal(launch(h, h.env, "sclaude-cli", "sclaude")[0], join(h.places.path, "claude"));
  } finally { h.done(); }
  const n = fixture({clis: ["grok"], dirs: ["nvm"]});
  try {
    assert.equal(launch(n, n.env, "sgrok-cli", "sgrok")[0], join(n.places.nvm, "grok"));
  } finally { n.done(); }
});

test("a profile without a complete key is not offered", () => {
  const h = fixture({keys: {sgrok: "BASE_URL=https://aimos.example/v1\nKEY=k\n", sclaude: null}});
  try {
    assert.deepEqual(availableProfiles(h.acp).map(p => p.value), ["codex"]);
  } finally { h.done(); }
});

test("key file errors and usage", () => {
  const cases = [
    ["KEY=k\n", /BASE_URL is required/],
    ["BASE_URL=u\nKEY=k\nKEY=x\n", /duplicate KEY/],
    ["BASE_URL=u\nKEY=k\nOTHER=1\n", /unknown parameter 'OTHER'.*:3/],
    ["BASE_URL=u\nKEY=k\nbroken\n", /invalid config line .*:3/],
    ['BASE_URL=u"x\nKEY=k\n', /BASE_URL contains unsupported characters/],
    ["# note\r\n\r\nBASE_URL=u\r\nKEY=k\r\n", null],
  ];
  for (const [text, error] of cases) {
    const h = fixture({keys: {scodex: text}});
    try {
      const r = check(h, {...h.acp, AIMOS_WORKDIR: h.work}, "scodex-cli", "scodex");
      if (error) { assert.equal(r.status, 1, text); assert.match(r.stderr, error); }
      else assert.equal(r.status, 0, r.stderr);
    } finally { h.done(); }
  }
  const h = fixture();
  try {
    assert.equal(spawnSync(join(repoBin, "scodex-cli"), [], {env: h.env}).status, 2);
    assert.equal(check(h, h.env, "scodex-cli", "bad/name").status, 2);
    assert.match(check(h, {...h.env, AIMOS_WORKDIR: h.work}, "scodex-cli", "scodex9").stderr, /config file not found/);
    assert.equal(check(h, {...h.env, AIMOS_WORKDIR: h.work}, "scodex-cli", "sgrok").status, 2, "a profile of another harness");
  } finally { h.done(); }
});

test("ROOT is required only without AIMOS_WORKDIR", () => {
  const h = fixture();
  try {
    assert.equal(check(h, {...h.acp, AIMOS_WORKDIR: h.work}, "scodex-cli", "scodex").status, 0);
    const bare = check(h, h.acp, "scodex-cli", "scodex");
    assert.equal(bare.status, 1);
    assert.match(bare.stderr, /ROOT is required/);
    writeFileSync(join(h.dir, ".scodex.key"), "BASE_URL=u\nKEY=k\nROOT=" + h.work + "\n");
    assert.equal(check(h, h.acp, "scodex-cli", "scodex").status, 0);
  } finally { h.done(); }
});

test("--check starts nothing and writes nothing", () => {
  const h = fixture();
  try {
    for (const [launcher, profile] of launchers)
      assert.equal(check(h, {...h.acp, AIMOS_WORKDIR: h.work}, launcher, profile).status, 0);
    for (const f of ["args.codex", "args.claude", "args.grok", ".claude", ".sagent"]) assert.ok(!existsSync(join(h.dir, f)), f);
  } finally { h.done(); }
});

test("permission flags are unchanged: full access outside ACP, none inside", () => {
  const h = fixture({dirs: ["path", "home-bin"]});
  try {
    const acp = {SCREEN_FULL_ACCESS: "0"};
    const codex = launch(h, h.env, "scodex-cli", "scodex");
    assert.ok(codex.includes("--ask-for-approval") && codex.includes("never"));
    assert.ok(!launch(h, h.env, "scodex-cli", "scodex2").some(a => /approval|bypass/.test(a)));
    assert.ok(launch(h, h.env, "scodex-cli", "scodex", {SCREEN_FULL_ACCESS: "1"}).includes("--dangerously-bypass-approvals-and-sandbox"));
    const codexAcp = launch(h, h.acp, "scodex-cli", "scodex", acp);
    assert.ok(!codexAcp.some(a => /approval|bypass/.test(a)), codexAcp.join(" "));
    assert.ok(launch(h, h.env, "sclaude-cli", "sclaude").includes("--dangerously-skip-permissions"));
    assert.ok(!launch(h, h.acp, "sclaude-cli", "sclaude", acp).includes("--dangerously-skip-permissions"));
    assert.ok(!launch(h, h.acp, "sgrok-cli", "sgrok", acp).includes("--always-approve"));
  } finally { h.done(); }
});

test("agent arguments and environment match the former launchers", () => {
  const h = fixture({dirs: ["path", "home-bin"]});
  try {
    const codex = launch(h, h.env, "scodex-cli", "scodex2", {}, ["resume", "x"]);
    assert.deepEqual(codex.slice(1, 4), ["--no-alt-screen", "-c", "check_for_update_on_startup=false"]);
    assert.ok(codex.includes('model_providers.aimos.base_url="https://aimos.example/v1"'));
    assert.deepEqual(codex.slice(-2), ["resume", "x"]);
    const claude = launch(h, h.env, "sclaude-cli", "sclaude", {}, ["-p", "hi"]);
    assert.deepEqual(claude.slice(1, 5), ["--dangerously-skip-permissions", "--settings", join(h.dir, ".claude/aimos-settings.json"), "--session-id"]);
    assert.deepEqual(claude.slice(-2), ["-p", "hi"]);
    assert.ok(readFileSync(join(h.dir, ".claude/aimos-settings.json"), "utf8").includes('"hasCompletedOnboarding": true'));
    assert.ok(!launch(h, h.env, "sclaude-cli", "sclaude", {}, ["--resume", "x"]).includes("--session-id"));
    assert.deepEqual(launch(h, h.env, "sgrok-cli", "sgrok", {}, ["x"]).slice(1), ["--model", "m", "x"]);
    const env = JSON.parse(readFileSync(join(h.dir, "env.grok"), "utf8"));
    assert.equal(env.XAI_API_KEY, "k");
    assert.equal(env.GROK_DEFAULT_MODEL, "m");
    const claudeEnv = launch(h, h.env, "sclaude-cli", "sclaude", {ANTHROPIC_API_KEY: "old", SCREEN_FULL_ACCESS: "1"}) &&
      JSON.parse(readFileSync(join(h.dir, "env.claude"), "utf8"));
    assert.equal(claudeEnv.ANTHROPIC_AUTH_TOKEN, "k");
    assert.equal(claudeEnv.ANTHROPIC_API_KEY, undefined);
    assert.equal(claudeEnv.SCREEN_FULL_ACCESS, undefined);
    assert.equal(claudeEnv.CLAUDE_CONFIG_DIR, join(h.dir, ".claude"));
  } finally { h.done(); }
});
