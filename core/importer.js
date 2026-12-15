import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { claudeActivities, terminalActivity } from "./activity.js";
import { externalTurnEnd } from "./harness.js";
import { boundary, records } from "./history.js";
import { hasLiveWriter, sameScreen } from "./screens.js";

function digest(text) { return createHash("sha256").update(text).digest("hex"); }

export function checkpointPath(directory, threadId, session) {
  return join(directory, digest(threadId + "/" + session) + ".json");
}

export class ChatImporter {
  constructor(threadId, binding, context, emit) {
    this.binding = binding;
    this.emit = emit;
    this.directory = join(context.dataDir, "chat-import");
    this.checkpoint = checkpointPath(this.directory, threadId, binding.session);
    this.position = {offset: 0, turn: null, lastAssistant: null};
    this.transcript = binding.transcript;
    this.running = Promise.resolve();
    this.open = false;
    this.closed = false;
  }

  async load() {
    await mkdir(this.directory, {recursive: true, mode: 0o700});
    try { this.position = JSON.parse(await readFile(this.checkpoint, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (this.position.activitySince === undefined) {
      this.position.activitySince = this.position.offset;
      await this.save();
    }
  }

  // All cursor advancement and terminal submission for this chat are serialized.
  serial(operation) {
    const result = this.running.then(operation);
    this.running = result.catch(() => {});
    return result;
  }

  begin(deltas) {
    if (this.open) return;
    deltas.push({kind: "turn.open"});
    this.open = true;
  }

  finish(deltas, status, error) {
    const accepted = this.position.accepted;
    if (accepted?.pendingHash && accepted.turnId === this.position.turn) {
      deltas.push({kind:"provider.warning", category:"general",
        summary:"The Codex turn ended before its transcript confirmed the submitted message."});
      delete this.position.accepted;
    }
    if (this.open) deltas.push({kind: "turn.boundary", status, ...(error ? {error: {message: error}} : {})});
    this.open = false;
    delete this.position.nextTurnSteer;
    const pending = this.position.pendingSteers;
    if ((status === "completed" || status === "interrupted") && pending?.length === 1 && pending[0].turnId === this.position.turn && pending[0].pastedAt)
      this.position.nextTurnSteer = pending[0];
    delete this.position.pendingSteers;
    this.position.turn = this.position.lastAssistant = null;
    delete this.position.calls;
  }

  async dispatchSteer(clientRequestId, turnId, offset, text, paste) {
    const pending = this.position.pendingSteers ??= [];
    if (pending.some(request => request.clientRequestId === clientRequestId)) return;
    // The Codex composer trims the outside of the submitted text. Whitespace
    // within a message, including blank lines, still distinguishes requests.
    const request = {clientRequestId, turnId, offset, hash: digest(text.trim())};
    pending.push(request);
    const submittedAt = Date.now();
    try {
      await this.save();
      await paste();
    } catch (error) {
      pending.splice(pending.indexOf(request), 1);
      await this.save();
      throw error;
    }
    // GNU Screen took the paste. Never issue another one to cross a boundary.
    request.pastedAt = submittedAt;
    await this.save();
  }

  // Claude and Grok logs have no turn IDs. A turn opens at a new user message
  // and closes at the harness's turn-end record or interruption notice.
  externalRow(record, deltas) {
    const message = record.message;
    if (message?.chunk) {
      // Keep a partially streamed Grok reply in the checkpoint.
      const pending = this.position.pendingText ??= {offset: record.offset, text: ""};
      pending.text += message.text;
      return;
    }
    const pending = this.position.pendingText;
    if (pending) {
      delete this.position.pendingText;
      this.begin(deltas);
      this.position.turn ??= "t" + pending.offset;
      this.assistant(pending.offset, pending.text, deltas);
    }
    if (this.binding.harness === "claude") {
      claudeActivities(record.event, this.position.calls ??= {})
        .forEach((activity, index) => this.activity(record.offset, activity, deltas, index));
    }
    const end = externalTurnEnd(record.event) ?? (message?.role === "interrupt" ? "interrupted" : undefined);
    if (end) {
      if (this.open || this.position.turn) this.finish(deltas, end);
      return;
    }
    if (!message) return;
    if (message.role === "assistant") {
      this.begin(deltas);
      this.position.turn ??= "t" + record.offset;
      this.assistant(record.offset, message.text, deltas);
      return;
    }
    // A message typed during a running turn joins it. Any other message starts a turn.
    // The workspace question can already have opened the turn before its first native message.
    if (!message.steer && this.position.turn) this.finish(deltas, "completed");
    const next = this.position.nextTurnSteer;
    delete this.position.nextTurnSteer;
    this.begin(deltas);
    this.position.turn ??= "t" + record.offset;
    const hash = digest(message.text.replace(/\r\n/g, "\n").trim());
    const accepted = this.position.accepted;
    const pendingSteers = this.position.pendingSteers ?? [];
    const index = pendingSteers.findIndex(request => record.offset >= request.offset && request.hash === hash);
    if (accepted && accepted.offset === record.offset) {
      deltas.push({kind: "input.accepted", clientRequestId: accepted.clientRequestId});
      delete this.position.accepted;
    } else if (index >= 0) {
      const [request] = pendingSteers.splice(index, 1);
      deltas.push({kind: "input.accepted", clientRequestId: request.clientRequestId});
    } else if (next && record.offset >= next.offset && next.hash === hash &&
        Date.parse(message.timestamp) >= next.pastedAt && Date.parse(message.timestamp) <= next.pastedAt + 20000) {
      deltas.push({kind: "input.accepted", clientRequestId: next.clientRequestId});
    } else deltas.push({kind: "input.provider", text: message.text});
  }

  row(record, deltas) {
    if (this.binding.harness && this.binding.harness !== "codex") return this.externalRow(record, deltas);
    const p = record.event.payload;
    if (record.event.type !== "event_msg") return;
    if (record.message) {
      const {role, text} = record.message;
      if (p.turn_id && this.position.turn && p.turn_id !== this.position.turn) this.finish(deltas, "completed");
      this.begin(deltas);
      if (p.turn_id) this.position.turn = p.turn_id;
      if (role === "user") {
        const accepted = this.position.accepted;
        const queued = this.position.queued;
        // Only the first native input after a turn boundary can consume
        // this receipt. Match by transcript time even when replaying a checkpoint.
        const next = this.position.nextTurnSteer;
        delete this.position.nextTurnSteer;
        const clientId = p.item?.client_id;
        if (queued && Object.hasOwn(queued, clientId)) {
          if (queued[clientId]) deltas.push({kind: "input.accepted", clientRequestId: queued[clientId]});
          delete queued[clientId];
        } else if (accepted && (accepted.pendingHash
          ? accepted.turnId === p.turn_id && record.offset > accepted.offset && digest(text.trim()) === accepted.pendingHash
          : accepted.offset === record.offset)) {
          deltas.push({kind: "input.accepted", clientRequestId: accepted.clientRequestId});
          delete this.position.accepted;
        } else if (next && p.turn_id && p.turn_id !== next.turnId && record.offset >= next.offset &&
                   Date.parse(record.event.timestamp) >= next.pastedAt &&
                   Date.parse(record.event.timestamp) <= next.pastedAt + 20000 && digest(text.trim()) === next.hash) {
          deltas.push({kind: "input.accepted", clientRequestId: next.clientRequestId});
        } else {
          const pending = this.position.pendingSteers;
          const hash = pending?.length && digest(text.trim());
          const index = pending?.findIndex(request => request.turnId === p.turn_id &&
            record.offset >= request.offset && request.hash === hash) ?? -1;
          if (index >= 0) {
            const [request] = pending.splice(index, 1);
            deltas.push({kind: "input.accepted", clientRequestId: request.clientRequestId});
          } else deltas.push({kind: "input.provider", text});
        }
      } else {
        this.assistant(record.offset, text, deltas);
      }
    } else if (p.type === "task_started") {
      if (this.position.turn && this.position.turn !== p.turn_id) this.finish(deltas, "completed");
      this.position.turn = p.turn_id;
      this.begin(deltas);
    } else if (p.type === "item_completed" || p.type === "thread_goal_updated") {
      const activity = terminalActivity(record.event);
      if (activity) this.activity(record.offset, activity, deltas);
    } else if (p.type === "task_complete" || p.type === "turn_aborted") {
      if (p.turn_id && this.position.turn && p.turn_id !== this.position.turn) return;
      if (p.last_agent_message && this.position.lastAssistant !== digest(p.last_agent_message)) {
        this.begin(deltas);
        this.assistant(record.offset, p.last_agent_message, deltas);
      }
      this.finish(deltas, p.type === "turn_aborted" ? "interrupted" : "completed");
    }
  }

  // An activity outside a turn, such as a compaction, is shown as its own turn.
  activity(offset, activity, deltas, index = 0) {
    const standalone = !this.open && !this.position.turn;
    this.begin(deltas);
    const key = {providerItemId: this.binding.session + "-" + offset + (index ? "-" + index : "")};
    deltas.push({kind:"item.open", key, item:activity.item}, {kind:"item.close", key, item:activity.item,
      status:activity.status, ...(activity.item.type === "command" && {aggregatedOutput:activity.item.aggregatedOutput, exitCode:activity.item.exitCode})});
    if (standalone) this.finish(deltas, "completed");
  }

  assistant(offset, text, deltas) {
    const key = {providerItemId: this.binding.session + "-" + offset};
    deltas.push({kind: "item.open", key, item: {type: "agentMessage", text: ""}},
      {kind: "item.textClose", key, channel: "agentMessage", text});
    this.position.lastAssistant = digest(text);
  }

  async save() {
    const pending = this.checkpoint + "." + randomUUID();
    await writeFile(pending, JSON.stringify(this.position), {mode: 0o600});
    await rename(pending, this.checkpoint);
  }

  async sync() {
    if (this.closed) return;
    if (!this.transcript) this.transcript = sameScreen(this.binding).transcript;
    if (!this.transcript) return;
    const file = await open(this.transcript);
    try {
      const size = (await file.stat()).size;
      if (size < this.position.offset) throw new Error("The Codex conversation was truncated");
      if (size === this.position.offset) return;
      const end = await boundary(file, size);
      if (end === this.position.offset) return;
      let batch = [];
      for await (const r of records(file, this.position.offset, end)) {
        this.row(r, batch);
        this.position.offset = r.next;
        if (batch.length >= 40) {
          this.emit(batch);
          await this.save();
          // Give bb time to persist events from large initial imports.
          await delay(100);
          batch = [];
        }
      }
      if (batch.length) this.emit(batch);
      await this.save();
    } finally { await file.close(); }
  }

  failTurn(message) {
    const batch = [];
    this.begin(batch);
    this.finish(batch, "failed", message);
    this.emit(batch);
  }

  async poll() {
    // Check before draining the transcript so a final boundary written just
    // before process exit takes precedence over the inferred interruption.
    const exited = (!this.transcript || this.open || this.position.turn) && hasLiveWriter(this.binding) === false;
    if (!exited || this.transcript) await this.sync();
    if (exited && (this.open || this.position.turn) && hasLiveWriter(this.binding) === false) {
      const batch = [];
      this.finish(batch, "interrupted");
      if (batch.length) this.emit(batch);
      await this.save();
    }
  }

  startWatching() {
    if (this.timer || this.closed) return;
    const tick = () => {
      if (this.closed) return;
      this.timer = setTimeout(() => {
        this.serial(async () => {
          if (this.closed) return;
          try { await this.poll(); }
          catch (error) {
            // Pause this reader until the next import or submission retries the sync.
            this.timer = null;
            this.failTurn(error.message);
            return;
          }
          tick();
        });
      }, 500);
    };
    tick();
  }

  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
