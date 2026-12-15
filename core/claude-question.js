// The transcript preserves Unicode, option descriptions and the tool call ID.
// A queue-operation or an attachment can follow a still-open question.
export function claudeTranscriptState(lines) {
  const resolved = new Set();
  let model, question, closed = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"message"') && !line.includes('"turn_duration"')) continue;
    const row = JSON.parse(line);
    if (row.isSidechain) continue;
    if (row.type === "system" && row.subtype === "turn_duration") closed = true;
    const blocks = row.message?.content;
    if (row.type === "user" && !row.isMeta) {
      if (typeof blocks === "string" || blocks?.some(b => b.type === "text")) closed = true;
      if (Array.isArray(blocks)) {
        for (const block of blocks) if (block.type === "tool_result") resolved.add(block.tool_use_id);
      }
    }
    if (row.type !== "assistant") continue;
    if (row.message?.model && row.message.model !== "<synthetic>") model ??= row.message.model;
    if (!closed && Array.isArray(blocks)) {
      const call = blocks.find(b => b.type === "tool_use" && b.name === "AskUserQuestion" && b.id && !resolved.has(b.id));
      const items = call?.input?.questions;
      if (Array.isArray(items) && items.length && items.every(q => typeof q.question === "string" &&
          Array.isArray(q.options) && q.options.length && q.options.every(o => typeof o.label === "string"))) {
        question = {panel: JSON.stringify(["claude", row.uuid, call.id]), questions: items.map(q => ({
          question:q.question, multiSelect:!!q.multiSelect,
          options:q.options.map(o => ({label:o.label, description:o.description ?? ""})),
        }))};
      }
    }
    if (model) break;
  }
  return {model, question};
}

export function claudeForm(viewport) {
  // Claude --name draws a right-aligned badge below the controls. Screen
  // pads that row with NUL cells. Never discard normal output after a form.
  const panel = viewport.replace(/\n\0+ [^\n\0]+ \0\s*$/u, "");
  const lines = panel.replaceAll("\0", "").trimEnd().split("\n");
  // Narrow Claude terminals drop the navigation hint and wrap the edit hint.
  const footer = lines.slice(-3).join(" ").replace(/\s+/g, " ");
  if (!/(?:to navigate|enter to (?:select|submit)).*esc to cancel$/i.test(footer) ||
      /\d+ more lines/i.test(footer)) return null;
  const start = lines.findLastIndex(line => /^\s*Ask\s/.test(line));
  if (start < 0) return null;
  const body = lines.slice(start + 1, -1);
  if (body.some(line => /^\s*[o❯>]?\s*1\. Submit answers\s*$/.test(line)) &&
      body.some(line => /^\s*2\. Cancel\s*$/.test(line))) return {review:true};
  const first = body.findIndex(line => /^\s*[o❯>]?\s*1\. /.test(line));
  if (first < 0) return null;
  const options = body.slice(first);
  return {
    title:body.slice(0, first).map(line => line.replace(/^\s*[│\x02] /, "")).join("\n").trim(),
    multi:options.some(line => /\d+\. \[.\] /.test(line)),
    checked:options.flatMap(line => {
      const match = /^(?:\s*[o❯>]?\s*)(\d+)\. \[[^ ]\] /.exec(line);
      return match ? [Number(match[1])] : [];
    }),
    custom:options.some(line => /\d+\. (?:\[.\] )?Type something else\s*$/.test(line)),
    editing:/enter to submit/i.test(footer),
    submit:options.some(line => /^\s*[o❯>]\s+Submit\s*$/.test(line)),
  };
}

// Allow space for wrapped labels, descriptions, borders and the custom editor.
export function claudeFormRows(questions, answers, cols) {
  const width = Math.max(1, cols - 10);
  return Math.min(500, Math.max(...questions.map((item, i) => {
    const fields = [item.question, ...item.options.flatMap(o => [o.label, o.description]), answers[i].text];
    return 14 + fields.join("\n").split("\n").reduce((n, line) =>
      n + Math.max(1, Math.ceil(2 * line.length / width)), 0);
  })));
}
