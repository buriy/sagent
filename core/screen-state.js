import {permissionRequest, questionFooterStart, queueHeader, windowLines} from "./question.js";

// Only inspect the current TUI controls. The transcript above the composer can
// quote any of these labels, including a previous question or mode switch.
export function approvalPrompt(viewport) {
  const lines = windowLines(viewport);
  if (permissionRequest(lines)) return true;
  const rows = lines.filter(row => row.trim());
  if (/^\s*enter to submit \| esc to cancel\s*$/i.test(rows.at(-1) ?? "")) {
    return /^\s*[›:>❯]?\s*2\. Cancel\s+Cancel this tool call\s*$/u.test(rows.at(-2) ?? "") &&
      /^\s*[›:>❯]?\s*1\. Allow\s+Run the tool and continue\s*$/u.test(rows.at(-3) ?? "");
  }
  if (!/^\s*Press enter to confirm or esc to cancel\s*$/i.test(rows.at(-1) ?? "")) return false;
  const first = rows.findLastIndex(row => /^\s*[›:>❯]?\s*1\. Yes, proceed \(y\)\s*$/u.test(row));
  if (first < 0) return false;
  // Match logical menu entries. The command prefix in the second option can
  // wrap onto any number of indented lines in a narrow terminal.
  const choices = rows.slice(first + 1, -1).map(row => row.trim()).join(" ");
  return /^(?:[›:>❯]?\s*2\. Yes, .+? \(p\) [›:>❯]?\s*3|[›:>❯]?\s*2)\. No, and tell Codex what to do differently \(esc\)$/u.test(choices);
}

export function screenState(title, viewport) {
  const rows = windowLines(viewport);
  if (approvalPrompt(viewport)) return {mode: null, activity: "Approval required"};
  const last = rows.at(-1) ?? "";
  if (/^\s*enter select . esc back\s*$/iu.test(last) &&
      rows.some(row => /Resume paused goal\?[\s\0]*$/i.test(row)) &&
      /1\. Resume goal\s+Mark it active and continue when idle\s+[›:>❯]?\s*2\. Leave paused\s+Keep it paused; use \/goal resume later$/u.test(
        rows.slice(0, -1).join(" ").trim().replace(/\s+/gu, " ")))
    return {mode:null, activity:"Resume goal?"};
  const footerStart = questionFooterStart(rows);
  if (footerStart >= 0 &&
      rows.some(row => /^\s*Question \d+\/\d+\b/.test(row) || queueHeader.test(row))) {
    const queued = /\bmain prompt\b|\^\] skip/i.test(rows.slice(footerStart).join(" "));
    return {mode: null, activity: "Questions", questionKind: queued ? "queued" : "blocking"};
  }

  const composer = rows.findLastIndex(row => /^\s*[›:>❯](?:\s|$)/u.test(row));
  const footer = composer >= 0 && composer < rows.length - 1 ? last : "";
  const mode = /\bPursuing goal\b/i.test(footer) ? "Goal mode" :
    /\bPlan mode\b/i.test(footer) ? "Plan mode" : null;
  const above = rows.slice(0, Math.max(0, composer)).join("\n").trimEnd();
  const queue = above.split(/\n\s*\n/).at(-1) ?? "";
  const hasQueue = /^(?:["•]\s+)?Queued follow-up inputs[ \t]*$/im.test(queue.trimStart());
  const queuedText = hasQueue && /^\s*shift\+[^\n]*\bedit last queued message\b/im.test(queue);
  const queuedQuestion = hasQueue &&
    /(?:^|\n)\s*[?❓]?\s*\d+ questions?\b[^\n]*\n\s*shift\+[^\n]* to answer$/iu.test(queue);
  // Codex only publishes the rollout item on completion. Its live spinner sits
  // just above the composer, or above the queued-input panel when one is open.
  const statusBlock = (hasQueue ? above.slice(0, above.lastIndexOf(queue)).trimEnd() : above).split(/\n\s*\n/).at(-1);
  const compacting = ["Working", "Thinking", "Waiting"].includes(title) &&
    /^\s*[^\p{L}\p{N}\s]\s+Compacting context \(\d[^)\n]*\besc to interrupt\)/imu.test(statusBlock ?? "");
  const activity = compacting ? "Compacting context" : queuedQuestion ? "Questions" : title === "Ready" ? "Idle" :
    ["Thinking", "Waiting", "Working"].includes(title) ? "Working" : null;
  return mode || activity || queuedText ? {mode, activity, ...(queuedQuestion && {questionKind: "queued"}),
    ...(queuedText && {queuedFollowUp: true})} : null;
}
