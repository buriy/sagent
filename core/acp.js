import {createHash, randomUUID} from "node:crypto";
import {mkdirSync, readFileSync} from "node:fs";
import {readFile, readdir, realpath, rename, stat, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, isAbsolute, relative} from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {availableProfiles} from "./profiles.js";
import {questionView} from "./question.js";
import {approvalPrompt} from "./screen-state.js";
import {answerApproval, approvalKey, readScreenViewport, lockTurn, newScreen, waitForScreenBinding} from "./screens.js";
import {ChatImporter} from "./importer.js";
import {interrupt, prepareTurn} from "./turn.js";

const {version} = JSON.parse(readFileSync(new URL("./package.json",import.meta.url),"utf8"));
const root = process.env.SAGENT_ACP_ROOT;
const context = {dataDir:root, tempDir:tmpdir()};
const profiles = availableProfiles();
const hash = text => createHash("sha256").update(text).digest("hex");
const fault = (message, code=-32602) => Object.assign(new Error(message), {rpcCode:code});
const missing = () => fault("Unknown session", -32002);
const filename = id => join(root, id + ".json");
const options = s => ({configOptions: s.binding ? [] : [{
  type:"select", configId:"profile", name:"Profile", currentValue:s.profile, options:profiles,
}]});

async function save(s) {
  const temp = filename(s.sessionId) + "." + randomUUID();
  await writeFile(temp, JSON.stringify(s), {mode:0o600});
  await rename(temp, filename(s.sessionId));
}

async function load(id) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw missing();
  try { return JSON.parse(await readFile(filename(id), "utf8")); }
  catch (e) { if (e.code === "ENOENT") throw missing(); throw e; }
}

async function directory(cwd) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) throw fault("Absolute cwd required");
  const path = await realpath(cwd);
  if (!(await stat(path)).isDirectory()) throw fault("Not a directory");
  if (process.env.SAGENT_WORKDIR) {
    const sub = relative(await realpath(process.env.SAGENT_WORKDIR), path);
    if (sub === ".." || sub.startsWith("../")) throw fault("Directory outside permitted root");
  }
  return path;
}

export async function serve(lines, send) {
  mkdirSync(root, {recursive:true, mode:0o700});
  const sessions = new Map();
  let initialized = false;
  function notify(s, update) {
    send({method:"session/update", params:{sessionId:s.sessionId, update}});
  }
  function state(s, status, stopReason) {
    notify(s, {sessionUpdate:"state_update", state:status, stopReason});
  }
  function message(s, role, messageId, text) {
    notify(s, {sessionUpdate:role + "_message", messageId, content:[{type:"text", text}]});
  }
  async function attach(s) {
    const entry = {s, release:await lockTurn(root,"session-" + s.sessionId)};
    sessions.set(s.sessionId,entry);
    return entry;
  }
  function detach(e) {
    e.importer?.close();
    e.release();
    sessions.delete(e.s.sessionId);
  }
  async function connect(e) {
    const s = e.s;
    if (!s.binding) {
      const b = await newScreen(s.cwd,s.sessionId,s.profile);
      s.binding = {id:b.id, session:b.session};
      await save(s);
      notify(s,{sessionUpdate:"config_option_update", configOptions:[]});
    }
    const b = await waitForScreenBinding(s.binding);
    if (b.ownerThreadId !== s.sessionId || b.harness !== s.profile) throw missing();
    const importer = new ChatImporter(s.sessionId,b,context,batch => {
      for (const item of batch) {
        if (item.kind === "item.textClose" && item.channel === "agentMessage") {
          const id = item.key.providerItemId;
          if (!s.messages.some(m => m.id === id)) {
            s.messages.push({role:"agent",id,text:item.text});
            message(s,"agent",id,item.text);
          }
        }
        if (item.kind === "turn.boundary" && s.active)
          e.stop = {completed:"end_turn",interrupted:"cancelled",failed:"error"}[item.status];
      }
    });
    await importer.load();
    e.importer = importer;
    return importer;
  }
  async function checkPermission(e) {
    if (e.permission || Date.now() < e.nextCheck) return;
    e.nextCheck = Date.now() + 1000;
    const binding = e.importer.binding;
    const {viewport} = await readScreenViewport(binding, context.tempDir);
    if (!approvalPrompt(viewport) || !e.s.active || e.stop) return;
    const form = questionView(viewport);
    if (!form?.canAnswer || !form.canAllow || form.permissionChoices) return;
    const id = randomUUID();
    e.permission = {id, key:approvalKey(binding, viewport), panel:form.approvalPanel};
    send({id,method:"session/request_permission",params:{
      sessionId:e.s.sessionId,title:form.approvalPanel,
      options:[{optionId:"yes",kind:"allow_once",name:"Allow once"},
        {optionId:"no",kind:"reject_once",name:"Reject once"}],
    }});
  }
  async function permissionResponse(rpc) {
    const e = [...sessions.values()].find(entry => entry.permission?.id === rpc.id);
    if (!e?.permission || !e.s.active || e.stop) return;
    const {key,panel} = e.permission;
    const decision = rpc.result?.outcome;
    const allow = !rpc.error && decision?.outcome === "selected" && decision.optionId === "yes";
    await e.importer.serial(() => answerApproval({...e.importer.binding,key,panel,allow},context));
    delete e.permission;
  }
  async function observe(e) {
    const {s,importer} = e;
    state(s,"running");
    try {
      while (sessions.get(s.sessionId) === e && !e.stop) {
        await importer.serial(() => importer.poll());
        if (!e.stop) await checkPermission(e);
        if (!e.stop) await delay(200);
      }
      if (!e.stop) return;
      delete e.permission;
      s.active = null;
      await save(s);
      state(s,"idle",e.stop);
    } catch (error) {
      console.error("Observation failed",error.name);
      state(s,"idle","error");
    }
  }
  async function request(method,p) {
    if (method === "initialize") {
      if (!Number.isInteger(p.protocolVersion)) throw fault("Protocol version required");
      initialized = p.protocolVersion >= 2;
      return {protocolVersion:2,info:{name:"sagent",version},capabilities:{session:{}}};
    }
    if (!initialized) throw fault("Initialize ACP v2 first",-32600);
    if (method === "session/list") {
      const files = (await readdir(root)).filter(f => /^[a-f0-9-]{36}\.json$/.test(f));
      const all = await Promise.all(files.map(f => load(f.slice(0,-5))));
      return {sessions:all.filter(s => !p.cwd || s.cwd === p.cwd).map(({sessionId,cwd})=>({sessionId,cwd}))};
    }
    if (method === "session/new") {
      if (!profiles.length) throw fault("No configured sagent profile",-32000);
      const s = {sessionId:randomUUID(),cwd:await directory(p.cwd),profile:profiles[0].value,messages:[]};
      await save(s);
      await attach(s);
      return {sessionId:s.sessionId,...options(s)};
    }
    if (method === "session/resume") {
      const current = sessions.get(p.sessionId);
      const s = current?.s ?? await load(p.sessionId);
      if (s.cwd !== await directory(p.cwd)) throw fault("Working directory mismatch");
      const e = current ?? await attach(s);
      if (p.replayFrom?.type === "start")
        for (const m of s.messages) message(s,m.role,m.id,m.text);
      if (s.active && !e.observing) {
        await connect(e);
        e.observing = observe(e);
      }
      return options(s);
    }
    const e = sessions.get(p.sessionId);
    if (!e) throw missing();
    const {s} = e;
    if (method === "session/set_config_option") {
      if (s.binding || p.configId !== "profile" || p.type !== "id" || !profiles.some(v=>v.value===p.value))
        throw fault("Invalid profile");
      s.profile=p.value;
      await save(s);
      return options(s);
    }
    if (method === "session/cancel" || method === "session/close") {
      if (s.active) {
        delete e.permission;
        await e.importer.serial(() => interrupt(e.importer,context));
        await e.observing;
      }
      if (method === "session/close") detach(e);
      return {};
    }
    if (method !== "session/prompt") throw fault("Unknown method",-32601);
    if (!Array.isArray(p.prompt) || !p.prompt.length || p.prompt.some(v=>v.type!=="text" || typeof v.text!=="string"))
      throw fault("Text prompt required");
    const text = p.prompt.map(v=>v.text).join("\n");
    if (!text.trim() || text.trimStart().startsWith("/") || /[\x00-\x08\x0b-\x1f\x7f]/.test(text))
      throw fault("Plain text required");
    const key = p.idempotencyKey;
    if (key != null && (typeof key!=="string" || !key)) throw fault("Invalid idempotency key");
    const old = key != null && s.messages.find(m=>m.key===key);
    if (old) {
      if (old.hash !== hash(text)) throw fault("Conflicting prompt");
      return {messageId:old.id};
    }
    if (s.pending) throw fault("Previous delivery is unconfirmed",-32000);
    if (s.active) throw fault("Session already running",-32000);
    const importer = e.importer ?? await connect(e);
    const id = randomUUID();
    s.pending = {id,key,hash:hash(text)};
    await save(s);
    const receipt = await prepareTurn(importer.binding,p.prompt,context);
    if (receipt.queuedId) throw fault("Queued delivery is unconfirmed",-32000);
    importer.position.accepted = {...receipt,clientRequestId:id};
    await importer.save();
    s.messages.push({...s.pending,role:"user",text});
    delete s.pending;
    s.active=id;
    e.stop=null;
    await save(s);
    message(s,"user",id,text);
    e.observing=observe(e);
    return {messageId:id};
  }
  try {
    for await (const line of lines) {
      let rpc;
      try {
        rpc=JSON.parse(line);
        if (rpc?.jsonrpc === "2.0" && !rpc.method && rpc.id != null && ("result" in rpc || "error" in rpc)) {
          await permissionResponse(rpc);
          continue;
        }
        if (rpc.jsonrpc!=="2.0" || typeof rpc.method!=="string") throw fault("Invalid request",-32600);
        const result=await request(rpc.method,rpc.params ?? {});
        if (rpc.id!=null) send({id:rpc.id,result});
      } catch (error) {
        const code = error.rpcCode ?? (rpc ? -32603 : -32700);
        if (rpc?.id !== undefined || !rpc) send({id:rpc?.id ?? null,error:{code,message:error.rpcCode ? error.message : "ACP operation failed"}});
        if (!error.rpcCode) console.error("ACP operation failed",rpc?.method,error.name,error.code);
      }
    }
  } finally { for (const e of sessions.values()) detach(e); }
}
