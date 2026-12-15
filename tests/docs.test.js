import test from "node:test";
import assert from "node:assert/strict";
import {readdirSync,readFileSync,existsSync} from "node:fs";
import {dirname,join} from "node:path";

test("English originals, Russian translations and local links match", () => {
  const files = new Set();
  function visit(dir) {
    for (const entry of readdirSync(dir,{withFileTypes:true})) {
      const file = join(dir,entry.name);
      if (entry.isDirectory() && (dir !== "." || file === "docs")) visit(file);
      if (entry.isFile() && file.endsWith(".md")) files.add(file);
    }
  }
  visit(".");
  assert.ok(files.has("README.md"));
  for (const file of files) {
    const other = file.endsWith(".RU.md") ? file.replace(/\.RU\.md$/,".md") : file.replace(/\.md$/,".RU.md");
    assert.ok(files.has(other),other);
    for (const [,url] of readFileSync(file,"utf8").matchAll(/\]\(([^)#]+\.md)\)/g))
      assert.ok(existsSync(join(dirname(file),url)),file+" links to "+url);
  }
});
