import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, unlinkSync, rmdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {screenCommands} from "../core/cli.js";

test("the new window retains the original descriptor limit", () => {
  const dir = mkdtempSync(join(tmpdir(),"limits-"));
  const env = {...process.env,SCREENDIR:dir,TERM:"xterm-256color"};
  delete env.STY;
  const limit = execFileSync("/bin/sh",["-c","ulimit -Sn"],{encoding:"utf8"}).trim();
  const {screen:[cmd,...args],window} = screenCommands(Number(limit));
  const output = join(dir,"limit");
  execFileSync(cmd,[...args,"-DmS","limit-check",...window.slice(0,-1),
    "/bin/sh","-c",'ulimit -Sn > "$1"',"sh",output],{env,timeout:5000});
  assert.equal(readFileSync(output,"utf8").trim(),limit);
  unlinkSync(output);
  rmdirSync(dir);
});
