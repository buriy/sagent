import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { boundary, records } from "./history.js";
import { interruptScreen, sendInput, sameScreen, lockTurn, ScreenExited } from "./screens.js";

// bb can coalesce several pending inputs on reconnect. Import controls never
// belong in the terminal, including when a visible prompt is queued with them.
export function screenInput(input, session) {
  return input.filter(part => {
    if (part.type !== "text") return true;
    const match = /^\/import(?: ([0-9a-f-]{36}))?$/.exec(part.text.trim());
    if (!match) return true;
    if (match[1] && match[1] !== session) throw new Error("The selected screen changed before import");
    return false;
  });
}

// Read only records appended after this submission, including when Codex creates
// its first transcript just after the paste.
export async function acknowledgment(binding, text, submittedAtOffset, {deadline = Date.now() + 20000} = {}) {
  let offset;
  let file;
  try {
    while (Date.now() < deadline) {
      if (!file) {
        const path = binding.transcript || sameScreen(binding).transcript;
        if (path) {
          file = await open(path);
          offset = await boundary(file, submittedAtOffset);
        }
      }
      if (file) {
        const size = (await file.stat()).size;
        if (size > offset) {
          const end = await boundary(file, size);
          let started;
          for await (const record of records(file, offset, end)) {
            offset = record.next;
            if (record.offset < submittedAtOffset) continue;
            // Claude and Grok have no turn IDs. The importer opens a turn at this message.
            if (binding.harness && binding.harness !== "codex") {
              if (record.message?.role === "user" && sameText(record.message.text, text))
                return {turnId: "t" + record.offset, offset: record.offset};
              continue;
            }
            if (record.event.type !== "event_msg") continue;
            const p = record.event.payload;
            if (p.type === "task_started") {
              const trigger = p.turn_attribution?.turn_trigger;
              started = p.turn_id && (!trigger || trigger === "user") ? {turnId: p.turn_id, offset: record.offset} : undefined;
            }
            if ((p.type === "task_complete" || p.type === "turn_aborted") && started?.turnId === p.turn_id)
              started = undefined;
            if (record.message?.role !== "user") continue;
            if (p.turn_id && record.message.text.trim() === text.trim()) {
              return {turnId: p.turn_id, offset: record.offset};
            }
          }
          // Codex can compact after starting a turn and before logging its input.
          // Return control to the importer, which confirms the exact message later.
          if (started) return {...started, pendingHash: createHash("sha256").update(text.trim()).digest("hex")};
        }
      }
      await delay(100);
    }
    throw new Error((binding.harness && binding.harness !== "codex" ? "The agent" : "Codex") +
      " did not acknowledge this message. Check the terminal draft before resending.");
  } finally { await file?.close(); }
}

// Terminals may normalize line endings and outer whitespace of a pasted message.
export function sameText(a, b) {
  return a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();
}

export function terminalPrompt(input, harness = "codex") {
  // Make the recap a normal conversation turn so its answer is imported into BB.
  if (input.length === 1 && input[0].type === "text" && input[0].text.trim() === "/recap")
    return "Briefly summarize this conversation so far in its language, including the current status and any remaining work.";
  const parts = input.map(item => {
    // Mention ranges annotate the serialized text. BB supplies resolved plugin context as additional input parts.
    if (item.type === "text") return item.text;
    if (item.type !== "localImage" && item.type !== "localFile")
      throw new Error("Upload the attachment as a file or image to send it to sagent.");
    // BB stages uploads on the terminal host before calling the provider.
    const path = /^file:\/\//i.test(item.path) ? fileURLToPath(item.path) : item.path;
    if (!isAbsolute(path)) throw new Error("BB must provide a local host path for the attachment.");
    const label = item.type !== "localImage" ? "Attached file" : harness === "codex" ? "Attached image (open with view_image)" : "Attached image";
    return label + ": " + JSON.stringify(path);
  });
  const text = parts.join("\n").replace(/\r\n/g, "\n");
  if (!text.trim()) throw new Error("sagent needs a non-empty message");
  return text;
}

export async function prepareTurn(binding, input, context, steer) {
  const text = terminalPrompt(input, binding.harness);
  const release = await lockTurn(context.dataDir, binding.session);
  try {
    const submission = await sendInput(binding, text, context.tempDir, steer);
    if (steer || submission.queuedId) return submission;
    return await acknowledgment(binding, text, submission.offset);
  } finally { release(); }
}

// Stop applies to the live Codex turn regardless of which client started it.
// Serialize Escape with BB pastes and confirm the boundary before detaching.
export async function interrupt(importer, context) {
  const release = await lockTurn(context.dataDir, importer.binding.session);
  try {
    const target = importer.position.turn;
    await importer.sync();
    if (!target || importer.position.turn !== target) return;
    await interruptScreen(importer.binding, context.tempDir, async () => {
      await importer.sync();
      return importer.position.turn === target;
    });
    const deadline = Date.now() + 12000;
    do {
      await delay(100);
      await importer.sync();
      if (importer.position.turn !== target) return;
    } while (Date.now() < deadline);
    throw new Error("The agent has not confirmed the interruption. Check the running terminal.");
  } catch (error) {
    // A stop is already complete when the bound terminal has exited.
    if (!(error instanceof ScreenExited)) throw error;
  } finally { release(); }
}
