import { externalMessage } from "./harness.js";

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
