import test from "node:test";
import assert from "node:assert/strict";
import {execFileSync, spawnSync} from "node:child_process";
import {mkdirSync, symlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {fixture, repoBin} from "./stubs.js";

test("help and named profiles work without keys", t => {
  const h = fixture({clis:[],keys:{scodex2:null}});
  t.after(h.done);
  symlinkSync(join(repoBin,"scodex"),join(h.dir,"scodex2"));
  for (const [dir,name] of [[repoBin,"sagent"],[h.dir,"scodex2"]])
    assert.match(execFileSync(join(dir,name),["--help"],{env:h.env,encoding:"utf8"}),new RegExp("Usage: "+name));
});

test("history reads UTF-8 across blocks, with and without a final newline", t => {
  const h = fixture();
  t.after(h.done);
  const row = (session_id,text)=>JSON.stringify({session_id,ts:123,text});
  for (const end of ["","\n"]) {
    writeFileSync(join(h.dir,"history.jsonl"),[row("first","первый"),row("second","ёж".repeat(90000)),
      row("third","последний")].join("\n")+end);
    const out = execFileSync(join(repoBin,"scodex"),["history"],{env:{...h.env,CODEX_HOME:h.dir},encoding:"utf8",timeout:3000});
    assert.match(out,/последний.*ёж.*первый/s);
    assert.ok(!out.includes("�"));
  }
});

test("duplicate names and foreign profiles cannot be stopped", t => {
  const h = fixture();
  const env = {...h.env,SCREENDIR:h.dir,TERM:"xterm-256color"};
  const children = [];
  t.after(async () => {
    for (const pid of children) process.kill(pid,"SIGTERM");
    await new Promise(resolve=>setTimeout(resolve,200));
    h.done();
  });
  const dir = join(h.dir,".sagent/screens");
  mkdirSync(dir,{recursive:true});
  for (const reason of [/No matching launcher/, /Ambiguous Screen name/]) {
    const file = join(h.dir,"pid"+children.length);
    execFileSync("screen",["-dmS","dup","/bin/sh","-c",'echo "$$ $STY" > "$1"; exec sleep 15',"sh",file],{env,timeout:3000});
    const [pid,id] = execFileSync("/bin/sh",["-c",'while ! test -s "$1"; do sleep 0.05; done; cat "$1"',"sh",file],
      {env,encoding:"utf8",timeout:2000}).trim().split(" ");
    children.push(Number(pid));
    writeFileSync(join(dir,"dup.json"),JSON.stringify({profile:"scodex2",harness:"codex",screen_pid:parseInt(id,10)}));
    const r = spawnSync(join(repoBin,"scodex"),["stop","dup"],{env,encoding:"utf8",timeout:3000});
    assert.equal(r.status,1);
    assert.match(r.stderr,reason);
    for (const pid of children) process.kill(pid,0);
  }
});
