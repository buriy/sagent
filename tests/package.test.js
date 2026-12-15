import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmdirSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {files} from "../distribution.mjs";

test("the ACP archive ships sagent only and relies on host Screen and Node.js", t => {
  const out = mkdtempSync(join(tmpdir(), "sagent package "));
  const {version} = JSON.parse(readFileSync("core/package.json"));
  const name = "sagent-" + version + ".tar.gz";
  t.after(() => {
    for (const file of [name, "sagent.json", "sagent.sha256"])
      rmSync(join(out, file), {force: true});
    rmdirSync(out);
  });
  execFileSync(process.execPath, ["package-acp.mjs", out], {timeout: 15000});
  const manifest = JSON.parse(readFileSync(join(out,"sagent.json")));
  assert.equal(manifest.version,version);
  for (const binary of Object.values(manifest.distribution.binary))
    assert.equal(binary.archive,name);
  const members = execFileSync("tar", ["-tzf", join(out, name)], {encoding: "utf8", timeout: 5000})
    .trimEnd().split("\n");
  assert.deepEqual(members.sort(), files);
  for (const file of members) {
    if (/^core\/[\w-]+\.js$/.test(file) || /^(bin|core)\/package\.json$/.test(file)) continue;
    assert.match(file, /^bin\/s(agent(-acp)?|rename|(codex|claude|grok)(-cli)?)$/);
    assert.match(readFileSync(file, "utf8"), /^#!\/usr\/bin\/env node\n/);
  }
});
