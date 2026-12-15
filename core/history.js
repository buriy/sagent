import {readdirSync, statSync} from "node:fs";
import {join} from "node:path";
import { externalMessage } from "./harness.js";

// Limit traversal to the agent's known layout. Never follow nested directory links.
export function transcriptPaths(harness, root, id) {
  const codex = harness === "codex";
  function matches(dir, entry) {
    const {name} = entry;
    if (harness === "grok") return entry.isDirectory() && (!id || name === id) &&
      statSync(join(dir, name, "updates.jsonl"), {throwIfNoEntry:false})?.isFile();
    if (!entry.isFile()) return false;
    if (codex) return name.startsWith("rollout-") && name.endsWith("-" + id + ".jsonl");
    return id ? name === id + ".jsonl" : name.endsWith(".jsonl");
  }
  const paths = [];
  function visit(dir, depth) {
    let entries;
    try { entries = readdirSync(dir, {withFileTypes:true}); }
    catch (error) { if (error.code === "ENOENT") return; throw error; }
    for (const entry of entries) {
      const name = entry.name;
      if (name.startsWith(".")) continue;
      if (depth) {
        if (entry.isDirectory()) visit(join(dir,name),depth-1);
        continue;
      }
      if (matches(dir, entry)) paths.push(join(dir,name));
    }
  }
  visit(join(root,harness === "claude" ? "projects" : "sessions"),codex ? 3 : 1);
  return paths;
}

const BLOCK = 65536;

function message(row, offset) {
  if (row.type !== "event_msg") {
    const external = externalMessage(row);
    return external && {offset, ...external};
  }
  const p = row.payload;
  let role, text;
  if (p.type === "item_completed" && ["UserMessage", "AgentMessage"].includes(p.item?.type)) {
    role = p.item.type === "UserMessage" ? "user" : "assistant";
    text = p.item.content.filter(c => typeof c.text === "string").map(c => c.text).join("\n");
  } else if (p.type === "user_message" || p.type === "agent_message") {
    role = p.type === "user_message" ? "user" : "assistant";
    text = p.message;
  }
  if (text) return {offset, role, text, timestamp: row.timestamp};
}

// Locate a whole JSONL record boundary. The last record may still be being written.
export async function boundary(file, end) {
  const block = Buffer.allocUnsafe(BLOCK);
  while (end > 0) {
    const start = Math.max(0, end - BLOCK);
    const {bytesRead} = await file.read(block, 0, end - start, start);
    const nl = block.subarray(0, bytesRead).lastIndexOf(10);
    if (nl >= 0) return start + nl + 1;
    end = start;
  }
  return 0;
}

export async function* records(file, start, end) {
  let offset = start;
  let fragments = [];
  while (start < end) {
    const block = Buffer.allocUnsafe(Math.min(BLOCK, end - start));
    const {bytesRead} = await file.read(block, 0, block.length, start);
    if (!bytesRead) throw new Error("The Codex log changed while reading it. Reopen the conversation.");
    let pos = 0;
    while (pos < bytesRead) {
      const nl = block.subarray(0, bytesRead).indexOf(10, pos);
      if (nl < 0) { fragments.push(block.subarray(pos, bytesRead)); break; }
      fragments.push(block.subarray(pos, nl));
      const raw = Buffer.concat(fragments);
      const next = start + nl + 1;
      const event = JSON.parse(raw.toString("utf8"));
      yield {message: message(event, offset), event, offset, next};
      fragments = [];
      offset = next;
      pos = nl + 1;
    }
    start += bytesRead;
  }
}
