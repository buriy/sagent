import test, {after} from "node:test";
import {fixture} from "./stubs.js";
import {readFileSync,readdirSync,statSync,realpathSync} from "node:fs";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {randomUUID} from "node:crypto";

const scope = randomUUID();
const host = fixture();
after(()=>host.done());
function run(requests, owner=scope) {
  const input = [["initialize",{protocolVersion:2}],...requests].map(([method,params],id) =>
    JSON.stringify({jsonrpc:"2.0",method,params,id})).join("\n")+"\n";
  const result = spawnSync("bin/sagent-acp",[],{
    input, encoding:"utf8", timeout:10000,
    env:{...host.env,SAGENT_SCOPE:owner,SAGENT_WORKDIR:host.work},
  });
  assert.equal(result.status,0,result.stderr);
  const responses = result.stdout.trim().split("\n").map(line=>JSON.parse(line));
  const init = responses.shift().result;
  assert.equal(init.protocolVersion,2);
  assert.equal(init.info.version,JSON.parse(readFileSync("core/package.json")).version);
  return responses;
}

test("session directory is constrained",()=>{
  assert.equal(run([["session/new",{cwd:"/"}]])[0].error.code,-32602);
});
test("session ownership, profile, close and resume",()=>{
  const cwd = realpathSync(host.work);
  const [{result}] = run([["session/new",{cwd}]]);
  const {sessionId,configOptions} = result;
  assert.ok(sessionId);
  assert.equal(run([["session/resume",{sessionId,cwd}]],randomUUID())[0].error.code,-32002);
  const [list,resume,profile,invalid,closed,after] = run([
    ["session/list",{}],["session/resume",{sessionId,cwd}],
    ["session/set_config_option",{sessionId,configId:"profile",type:"id",value:configOptions[0].currentValue}],
    ["session/prompt",{sessionId,prompt:[{type:"text",text:"/quit"}]}],
    ["session/close",{sessionId}],["session/close",{sessionId}],
  ]);
  assert.deepEqual(list.result.sessions,[{sessionId,cwd}]);
  assert.deepEqual(resume.result.configOptions,configOptions);
  assert.deepEqual(profile.result.configOptions,configOptions);
  assert.equal(invalid.error.code,-32602);
  assert.deepEqual(closed.result,{});
  assert.equal(after.error.code,-32002);
});

test("ACP uses private stable socket directories per scope", () => {
  const root = host.dir + "/.sagent/pty";
  const owner = randomUUID();
  run([],owner);
  const names = readdirSync(root);
  run([],owner);
  assert.deepEqual(readdirSync(root),names);
  run([],randomUUID());
  assert.equal(readdirSync(root).length,names.length+1);
  for (const name of names) assert.equal(statSync(root+"/"+name).mode & 0o077,0);
});
