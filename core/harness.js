// Terminal agent CLIs that Screen can follow. Codex keeps its full integration:
// queue, questions, approvals, planning and goals. Other harnesses support
// listing, history import, message submission and Stop.
export const harnesses = {
  codex: {name: "Codex", profile: /^scodex[\w.-]*$/, process: "codex", launcher: "scodex-cli", launchProfile: "scodex"},
  claude: {name: "Claude", profile: /^sclaude[\w.-]*$/, process: "claude", launcher: "sclaude-cli", launchProfile: "sclaude"},
  grok: {name: "Grok", profile: /^sgrok[\w.-]*$/, process: "grok", launcher: "sgrok-cli", launchProfile: "sgrok"},
};

// Claude and Grok drop keyboard input until their TUI draws the input footer.
export function externalReady(viewport) {
  return /shift\+tab/i.test(viewport);
}

// Match the complete Grok startup form. A quotation in a chat is not a decision prompt.
export function grokWorkspaceTrust(viewport) {
  const heading = "Do you trust the contents of this directory?";
  const rows = viewport.trim().split("\n").map(line => line.trim()).filter(Boolean);
  return rows.slice(0, -3).includes(heading) && /^Yes, proceed +y$/.test(rows.at(-3)) &&
    /^No, quit +n$/.test(rows.at(-2)) && /^Grok Build +[\d.]+ *\[[\w.-]+\]$/.test(rows.at(-1));
}

export function harnessOf(record) {
  const harness = harnesses[record?.harness];
  return harness && typeof record.profile === "string" && harness.profile.test(record.profile) ? record.harness : undefined;
}

// Screen names of terminals created by BB. The UUID keeps them unique per launch.
export const bbScreenName = /^bb-(codex|claude|grok)-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function blocksText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter(c => c?.type === "text" && typeof c.text === "string").map(c => c.text).join("\n");
}

// Claude wraps long terminal pastes with paired tags. Match the entire input
// so separate pastes or surrounding typed text cannot confirm a submission.
function claudeInput(text) {
  const paste = /^\r?\n\r?\n<pasted_content id="([a-f0-9]+)">\r?\n([\s\S]*?)\r?\n<\/pasted_content id="\1">\r?\n$/.exec(text);
  return paste && !/<\/?pasted_content id="/.test(paste[2]) ? paste[2] : text;
}

// Claude Code records each content block separately. Tool results, meta rows,
// compaction summaries and local command echoes are not conversation messages.
function claudeMessage(row) {
  if (row.isSidechain || row.isMeta || row.isCompactSummary) return;
  if (row.type === "attachment" && row.attachment?.type === "queued_command") {
    const text = typeof row.attachment.prompt === "string" ? row.attachment.prompt : "";
    if (!text || text.startsWith("<task-notification>")) return;
    return {role: "user", text: claudeInput(text), steer: true};
  }
  if (row.type !== "user" && row.type !== "assistant") return;
  const text = blocksText(row.message?.content);
  if (!text) return;
  if (row.type === "user") {
    if (/^\[Request interrupted by user/.test(text)) return {role: "interrupt", text};
    if (/^<(?:command-|local-command-|task-notification>)/.test(text)) return;
  }
  return {role: row.type, text: row.type === "user" ? claudeInput(text) : text};
}

// Grok writes ACP session updates. Assistant text arrives in chunks;
// the importer joins consecutive chunks into one message.
function grokMessage(row) {
  const update = row.params?.update;
  switch (update?.sessionUpdate) {
    case "user_message_chunk": {
      let text = update.content?.type === "text" ? update.content.text : "";
      if (!text || /^<(?:system-reminder|user_info|rules)>/.test(text)) return;
      const query = /<user_query>\n?([\s\S]*?)\n?<\/user_query>/.exec(text);
      const steer = /^The user sent a message while you were working:/.test(text);
      if (query) text = query[1];
      else if (steer) return;
      return {role: "user", text, ...(steer && {steer: true})};
    }
    case "agent_message_chunk": {
      const text = update.content?.type === "text" ? update.content.text : "";
      return text ? {role: "assistant", text, chunk: true} : undefined;
    }
  }
}

export function rowHarness(row) {
  if (row.type === "event_msg" || row.type === "session_meta" || row.type === "response_item" || row.type === "turn_context") return "codex";
  if (row.method && row.params) return "grok";
  if (row.sessionId || row.uuid || row.type === "user" || row.type === "assistant") return "claude";
}

export function externalMessage(row) {
  const harness = rowHarness(row);
  const message = harness === "claude" ? claudeMessage(row) : harness === "grok" ? grokMessage(row) : undefined;
  if (!message) return;
  const timestamp = typeof row.timestamp === "number" ? new Date(row.timestamp * 1000).toISOString() : row.timestamp;
  return {...message, timestamp};
}

// The end of a harness turn: completed or interrupted.
export function externalTurnEnd(row) {
  if (row.type === "system" && row.subtype === "turn_duration" && !row.isSidechain) return "completed";
  const update = row.params?.update;
  if (update?.sessionUpdate !== "turn_completed") return;
  if (update.stop_reason === "error") return "failed";
  return ["cancelled", "interrupted"].includes(update.stop_reason) ? "interrupted" : "completed";
}

// A screen name from a chat title: up to three upper-case words or numbers
// joined by "-". Latin words usually name the subject (product, ticket,
// person), so they win; a Russian-only title is transliterated.
const skipWords = new Set(["a", "an", "and", "the", "for", "of", "to", "in", "on", "with", "from", "by", "at", "is",
  "и", "в", "во", "на", "с", "со", "по", "для", "из", "к", "о", "об", "от", "до", "за", "у", "не", "что", "как"]);
const cyrillic = {а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"e",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",
  п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"kh",ц:"ts",ч:"ch",ш:"sh",щ:"shch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya"};
export function screenNameFromTitle(title, taken = new Set()) {
  const words = (String(title).match(/\p{N}+(?:\.\p{N}+)+|[\p{L}\p{N}]+(?:_[\p{L}\p{N}]+)*/gu) ?? []).filter(word => !skipWords.has(word.toLowerCase()));
  const latin = words.filter(word => /^[A-Za-z0-9._]+$/.test(word));
  const chosen = (latin.length ? latin : words.map(word =>
    [...word.toLowerCase()].map(c => cyrillic[c] ?? (/[a-z0-9._]/.test(c) ? c : "")).join("")))
    .filter(Boolean).slice(0, 3).map(word => word.slice(0, 16).toUpperCase());
  if (!chosen.length) return;
  const base = chosen.join("-");
  let name = base;
  for (let n = 2; taken.has(name); n++) name = base + "-" + n;
  return name;
}

// Codex prints "<model> <effort> · <cwd>" in its footer. Display names can contain spaces;
// a screen hardcopy can replace the separator with another single character.
const reasoningEfforts = "none|minimal|low|medium|high|xhigh|max|ultra";
export function codexFooterModel(viewport) {
  const rows = [...String(viewport).matchAll(new RegExp("^\\s*(\\S.*?)\\s+(" + reasoningEfforts + ")\\s+\\S\\s", "gmu"))];
  const last = rows.at(-1);
  return last ? {model: last[1], effort: last[2]} : {};
}

// Match the focused Claude switch dialog, including its selected answer and footer.
export function claudeSwitchConfirmation(viewport, model) {
  const panel = /(?:^|\n) *Switch model\? *\n[^\0]*?\n *[o›❯] 1\. Yes, switch to ([A-Za-z]+)(?: [\d.]+)? *\n +2\. No, go back *\n\s*Enter to confirm [^\n]*Esc to cancel\s*$/u.exec(viewport);
  return panel?.[1].toLowerCase() === model;
}

export function claudeModelReceipt(row, model) {
  if (row.type !== "user" || row.rowSource !== "local" || row.isSidechain) return false;
  const output = /^<local-command-stdout>Set model to `([a-z]+)(?: [\d.]+)?`(?: and saved as your default for new sessions)?<\/local-command-stdout>$/i.exec(row.message?.content);
  return output?.[1].toLowerCase() === model;
}

// Claude Code resolves these aliases to the current model of each family.
export const claudeModels = [{id: "opus", label: "Opus", efforts: []}, {id: "sonnet", label: "Sonnet", efforts: []},
  {id: "haiku", label: "Haiku", efforts: []}];
