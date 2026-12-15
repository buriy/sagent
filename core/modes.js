import { open } from "node:fs/promises";
import { boundary } from "./history.js";

const modes = new Map();
const models = new Map();
const turnContext = Buffer.from('"type":"turn_context"');

function modelRecord(line) {
  if (!line.includes(turnContext) && !line.includes(settings)) return;
  const {type, payload} = JSON.parse(line.toString());
  const source = type === "turn_context" ? payload :
    type === "event_msg" && payload.type === "thread_settings_applied" ?
      payload.thread_settings?.collaboration_mode?.settings : null;
  if (!source || typeof source.model !== "string" || !source.model || source.model.length > 200) return;
  const effort = source.effort ?? source.reasoning_effort;
  return {model:source.model, ...(typeof effort === "string" && effort.length <= 40 && {effort})};
}

export function transcriptModel(path, signal) {
  return latestValue(path, signal, models, modelRecord, {});
}
const questions = new Map();
const settings = Buffer.from('"type":"thread_settings_applied"');
const started = Buffer.from('"type":"task_started"');
const questionCall = Buffer.from('"name":"request_user_input');

// The mode of a finished turn survives a later change to the composer mode.
const turnModes = new Map();
const aborted = Buffer.from('"type":"turn_aborted"');
const goalUpdated = Buffer.from('"type":"thread_goal_updated"');

function turnModeRecord(line) {
  if (!line.includes(started) && !line.includes(aborted) && !line.includes(goalUpdated)) return;
  const {type, payload} = JSON.parse(line.toString());
  if (type !== "event_msg") return;
  if (payload.type === "turn_aborted") return "normal";
  if (payload.type === "thread_goal_updated" && payload.goal?.status === "complete") return "goal";
  if (payload.type !== "task_started") return;
  if (payload.collaboration_mode_kind === "plan") return "plan";
  return payload.turn_attribution?.turn_trigger === "goal" ? "goal" : "normal";
}

export function lastTurnMode(path, signal) {
  return latestValue(path, signal, turnModes, turnModeRecord, "normal");
}

function modeRecord(line) {
  if (!line.includes(settings) && !line.includes(started)) return;
  const {type, payload} = JSON.parse(line.toString());
  if (type !== "event_msg") return;
  const mode = payload.type === "thread_settings_applied" ? payload.thread_settings?.collaboration_mode?.mode :
    payload.type === "task_started" ? payload.collaboration_mode_kind : null;
  if (mode === "plan" || mode === "default") return mode === "plan";
}

function questionRecord(line) {
  if (!line.includes(questionCall)) return;
  const {type, payload} = JSON.parse(line.toString());
  if (type === "response_item" && payload.type === "function_call" &&
      ["request_user_input", "request_user_input_async"].includes(payload.name)) {
    let prompts = [];
    if (payload.name === "request_user_input_async" && typeof payload.arguments === "string") {
      try { prompts = JSON.parse(payload.arguments)?.questions; } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    return {id: payload.call_id, prompts: Array.isArray(prompts) ? prompts : []};
  }
}

// On the first scan only the latest matching record matters. Subsequent scans
// stop at the last complete record previously inspected, even after a partial write.
async function latestValue(path, signal, cache, decode, initial) {
  if (!path) return initial;
  const file = await open(path);
  try {
    signal?.throwIfAborted();
    const {size, ino, mtimeMs} = await file.stat();
    const previous = cache.get(path);
    const sameFile = previous?.ino === ino;
    if (sameFile && previous.size === size && previous.mtimeMs === mtimeMs) return previous.value;
    const appended = sameFile && previous.size < size;
    const floor = appended ? previous.end : 0;
    let value = appended ? previous.value : initial;
    const end = await boundary(file, size);
    for (let pos = end; pos > floor;) {
      signal?.throwIfAborted();
      const target = pos - 128 * 1024;
      const start = target <= floor ? floor : Math.max(floor, await boundary(file, target));
      const chunk = Buffer.allocUnsafe(pos - start);
      let read = 0;
      while (read < chunk.length) {
        const {bytesRead} = await file.read(chunk, read, chunk.length - read, start + read);
        if (!bytesRead) throw new Error("The Codex transcript changed while reading its controls.");
        read += bytesRead;
      }
      let next;
      for (let newline = chunk.length - 1; newline >= 0;) {
        const last = newline === 0 ? -1 : chunk.lastIndexOf(10, newline - 1);
        next = decode(chunk.subarray(last + 1, newline));
        if (next !== undefined) break;
        newline = last;
      }
      if (next !== undefined) { value = next; break; }
      pos = start;
    }
    if (cache.get(path) === previous) cache.set(path, {ino, size, mtimeMs, end, value});
    return value;
  } finally { await file.close(); }
}

export function planningMode(path, signal) {
  return latestValue(path, signal, modes, modeRecord, false);
}

export function latestQuestionCall(path, signal) {
  return latestValue(path, signal, questions, questionRecord, null);
}

export async function latestQuestionId(path, signal) {
  return (await latestQuestionCall(path, signal))?.id ?? null;
}

export function modeChangeNotice(action, state) {
  if (action === "goal-start" && state.goal !== "none" && state.goal !== "complete")
    return "This conversation already has a goal. To replace it, send /goal end, then send the new goal.";
  if (state.goal === "none" && ["goal-pause", "goal-resume"].includes(action))
    return "This conversation has no goal. Start one with /goal followed by the objective.";
  if (action.startsWith("plan-") && state.planning !== (action === "plan-on") &&
      ["Working", "Compacting context", "Questions"].includes(state.activity)) {
    return "Codex changes planning mode between turns. To switch now, choose “Stop and " +
      (action === "plan-on" ? "start" : "end") + " planning” in the chat header.";
  }
}

export function parseModeCommand(text) {
  if (text.trim() === "/compact") return {action:"compact"};
  if (!/^\/(?:plan|goal)(?:\s|$)/.test(text.trim())) return null;
  const line = text.trim();
  if (/[\x00-\x1f\x7f]/u.test(line)) throw new Error("Enter a mode command on one line.");
  const match = /^\/(plan|goal)(?: +(.*))?$/.exec(line);
  const arg = match?.[2] ?? "";
  if (match?.[1] === "plan") {
    if (["", "start", "on"].includes(arg)) return {action:"plan-on"};
    if (["end", "off", "stop"].includes(arg)) return {action:"plan-off"};
    throw new Error("Use /plan start or /plan end.");
  }
  if (!arg) return {action:"status"};
  if (["end","clear","stop"].includes(arg)) return {action:"goal-clear"};
  if (["pause","resume"].includes(arg)) return {action:"goal-" + arg};
  const objective = arg.replace(/^start(?: +|$)/,"").trim();
  if (!objective || ["clear","edit","pause","resume"].includes(objective))
    throw new Error("Use /goal followed by a goal objective, or /goal pause, resume, or end.");
  return {action:"goal-start", objective};
}
