// The goal store can outlive the rollout and records completions between turns.
// Read goals from Codex on every pass, batching threads with the same home and executable.
import { spawn } from "node:child_process";
import { readFileSync, readlinkSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

export function codexRuntime(binding) {
  if (process.platform === "darwin") {
    const {exe, inode, configDir:home, cwd} = binding;
    if (!exe || !home || !cwd || String(statSync(exe, {bigint:true}).ino) !== inode)
      throw Object.assign(new Error("Codex executable changed since discovery"), {code:"ESRCH"});
    return {exe, home, cwd, path:exe};
  }
  if (process.platform !== "linux") throw new Error("Unsupported platform: " + process.platform);
  const proc = "/proc/" + binding.pid;
  const entry = readFileSync(proc + "/environ", "utf8").split("\0").find(s => s.startsWith("CODEX_HOME="));
  const exe = proc + "/exe";
  return {exe, home:entry?.slice(11) ?? process.env.CODEX_HOME, cwd:proc + "/cwd", path:readlinkSync(exe)};
}

export class GoalConnection {
  constructor(exe, home) {
    this.child = spawn(exe, ["app-server", "--listen", "stdio://"], {
      stdio: ["pipe", "pipe", "ignore"], env: {...process.env, ...(home && {CODEX_HOME: home})},
    });
    this.lines = createInterface({input: this.child.stdout});
    this.replies = this.lines[Symbol.asyncIterator]();
    this.child.once("error", () => this.close());
    this.child.stdin.on("error", () => this.close());
    this.nextId = 0;
  }

  close(force = false) {
    clearTimeout(this.idleTimer);
    this.lines.close();
    this.child.stdin.destroy();
    this.child.kill(force ? "SIGKILL" : "SIGTERM");
  }

  send(row) {
    this.child.stdin.write(JSON.stringify(row) + "\n");
  }

  async reply() {
    for (;;) {
      const {value, done} = await this.replies.next();
      if (done) throw new Error("Codex closed the connection before returning the goal status.");
      const reply = JSON.parse(value);
      if (Number.isInteger(reply.id) && !reply.method) return reply;
    }
  }

  async request(method, params) {
    await this.initialize();
    const id = this.nextId++;
    this.send({id, method, params});
    const reply = await this.reply();
    if (reply.id !== id) throw new Error("Unexpected Codex response ID.");
    if (reply.error) throw new Error(reply.error.message ?? "Codex request failed.");
    return reply.result;
  }

  async initialize() {
    if (this.nextId === 0) {
      this.send({id: this.nextId++, method: "initialize", params: {
        clientInfo: {name: "bb-screen", version: "1"}, capabilities: {experimentalApi: true},
      }});
      const reply = await this.reply();
      if (reply.id !== 0 || reply.error) throw new Error(reply.error?.message ?? "Invalid Codex initialize reply.");
      this.send({method: "initialized"});
    }
  }

  async read(sessions, goals) {
    await this.initialize();
    const pending = new Map();
    for (const binding of sessions) {
      const id = this.nextId++;
      pending.set(id, binding);
      this.send({id, method: "thread/goal/get", params: {threadId: binding.session}});
    }
    while (pending.size) {
      const reply = await this.reply();
      const b = pending.get(reply.id);
      if (!b) throw new Error("Unexpected Codex goal response ID.");
      pending.delete(reply.id);
      if (reply.error && (b.transcript || reply.error.message !== "thread not found: " + b.session))
        goals.set(b.session, "unavailable");
      else goals.set(b.session, reply.result?.goal?.status ?? "none");
    }
  }
}

// Only the inventory worker retains idle connections. Controls still use a
// one-shot client. A checked-out connection belongs to one read until all its
// replies arrive, so cancellation cannot consume another request's replies.
export class GoalConnectionPool {
  #idle = new Map();

  take(key) {
    const client = this.#idle.get(key);
    if (client) {
      clearTimeout(client.idleTimer);
      this.#idle.delete(key);
      if (client.child.exitCode === null && client.child.signalCode === null && !client.child.stdin.destroyed) return client;
      client.close();
    }
  }

  release(key, client) {
    this.#idle.get(key)?.close();
    this.#idle.set(key, client);
    client.idleTimer = setTimeout(() => {
      this.#idle.delete(key);
      client.close();
    }, 30_000).unref();
  }

  close() {
    for (const client of this.#idle.values()) client.close();
    this.#idle.clear();
  }
}

export async function readGoals(bindings, signal, pool) {
  const groups = new Map(), goals = new Map();
  for (const b of bindings) {
    let group;
    try {
      const {exe, home, path} = codexRuntime(b);
      // Keep Codex's original per-path/home grouping. Old terminals can
      // hold several unlinked copies of the same installed executable.
      const key = JSON.stringify([path, home]);
      group = groups.get(key);
      if (!group) {
        const {dev, ino} = statSync(exe, {bigint: true});
        group = {poolKey: JSON.stringify([key, String(dev), String(ino)]), exe, home, sessions: []};
        groups.set(key, group);
      }
    } catch (err) {
      if (!["ENOENT","ESRCH","EACCES","EPERM"].includes(err.code)) throw err;
      goals.set(b.session, "unavailable");
      continue;
    }
    group.sessions.push(b);
  }
  for (const {poolKey, exe, home, sessions} of groups.values()) {
    signal?.throwIfAborted();
    const client = pool?.take(poolKey) ?? new GoalConnection(exe, home);
    const stop = () => client.close(true);
    const timer = setTimeout(stop, 6000);
    signal?.addEventListener("abort", stop, {once: true});
    let complete = false;
    try {
      await client.read(sessions, goals);
      complete = true;
    } catch {
      signal?.throwIfAborted();
      for (const b of sessions) if (!goals.has(b.session)) goals.set(b.session, "unavailable");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      if (pool && complete && !signal?.aborted) pool.release(poolKey, client);
      else client.close();
    }
  }
  return goals;
}

// The models the terminal's own Codex offers in its /model picker.
export async function listCodexModels(binding, signal) {
  const {exe, home} = codexRuntime(binding);
  const client = new GoalConnection(exe, home);
  const stop = () => client.close(true);
  const timer = setTimeout(stop, 15000);
  signal?.addEventListener("abort", stop, {once: true});
  try {
    const {data} = await client.request("model/list", {});
    return data.filter(m => !m.hidden).map(m => ({id: m.id, label: m.displayName || m.id,
      efforts: (m.supportedReasoningEfforts ?? []).map(e => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort}));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    client.close();
  }
}
