// GNU Screen pads a narrow window with a vertical divider on a wider display.
// A windows query can also paint the window title below the Codex footer.
export function windowLines(viewport) {
  const rows = viewport.trimEnd().split("\n");
  const edge = rows.at(-1)?.trimEnd().lastIndexOf("|") ?? -1;
  const hasDivider = edge > 0 && rows.slice(-4).length === 4 &&
    rows.slice(-4).every(row => row.trimEnd().endsWith("|")) &&
    rows.some(row => row.trim() === "|" && row.indexOf("|") === edge);
  const lines = rows.map(row => (hasDivider ? row.replace(/\s*\|\s*$/, "") : row).trimEnd());
  while (lines.length && (!lines.at(-1) || /^\s*\d+:(?:Working|Thinking|Waiting|Ready|Starting)\s*$/.test(lines.at(-1)) ||
    /^\(\d+,\d+\)\/\(\d+,\d+\)\+\d+\s/.test(lines.at(-1)))) lines.pop();
  return lines;
}

export const questionFooter = /\b(?:enter to submit (?:answers?|all)|tab to add notes|enter submit.*(?:skip|main prompt))\b/i;

// Codex wraps keyboard hints onto another row at normal Screen widths.
export function questionFooterStart(lines) {
  let i = lines.length - 1;
  while (i > 0 && /^(?:esc to interrupt|[^|]{1,18}(?:to navigate questions|change question|main prompt|next question))(?=$|\s*\|)/i.test(lines[i].trim())) i--;
  return questionFooter.test(lines[i] ?? "") ? i : -1;
}

export const queueHeader = /^\s*["•]?\s*Queued follow-up inputs\s*$/i;

function followUp(rows, collapsed) {
  const lines = rows.filter(row => row.trim());
  const progress = /^(?:Question \d+\/\d+\b|\d+ of \d+$)/i.test(lines[0]?.trim()) ? lines.shift().trim() : "";
  const option = collapsed ? /^\s*•\s+(.+)$/u : /^\s*(?:[›❯>:]\s*)?(\d+)\.\s+(.+)$/u;
  const selected = !collapsed && lines.find(row => /^\s*[›❯>:]\s*\d+\./u.test(row));
  const first = collapsed ? lines.findIndex(row => option.test(row)) :
    lines.findLastIndex(row => option.exec(row)?.[1] === "1" && (!selected || row.search(/\d/) === selected.search(/\d/)));
  const choices = [];
  if (first > 0) {
    let labelColumn;
    for (const row of lines.slice(first)) {
      // Codex aligns wrapped text under the label, including continuations
      // that start with a digit and could otherwise look like another option.
      if (labelColumn !== undefined && row.search(/\S/u) >= labelColumn) {
        choices[choices.length - 1] += " " + row.trim();
        continue;
      }
      const match = option.exec(row);
      if (match && (collapsed || Number(match[1]) === choices.length + 1)) {
        choices.push(match.at(-1));
        labelColumn = row.length - match.at(-1).length;
      }
      else { choices.length = 0; break; }
    }
  }
  const text = (choices.length ? lines.slice(0, first) : lines).map(row => row.trim());
  return {heading: text.shift() || (collapsed ? "" : "Question from Codex"), body: text.join("\n"), choices, progress,
    fields: [], canAnswer: false, canAllow: false, details: "", collapsed, command: false};
}

// Codex prints a hotkey beside each available grant scope. Match the whole
// option list and footer so quoted transcript text cannot authorize a grant.
export function permissionRequest(lines) {
  if (lines.at(-1)?.trim() !== "Press enter to confirm or esc to cancel") return null;
  const heading = "Would you like to grant these permissions?";
  const start = lines.findLastIndex(line => line.trim() === heading);
  if (start < 0) return null;
  const content = lines.slice(start + 1, -1);
  const first = content.findIndex(row => /^\s*[›:>❯]?\s*1\. Yes, grant\b/u.test(row));
  if (first < 0) return null;
  const options = content.slice(first).join("\n").trim().split(/\n(?=\s*[›:>❯]?\s*\d+\. )/u).filter(s => s.trim());
  const labels = {y:"Yes, grant these permissions for this turn", r:"Yes, grant for this turn with strict auto review",
    a:"Yes, grant these permissions for this session", d:"No, continue without permissions"};
  const permissionChoices = [];
  for (const [i, option] of options.entries()) {
    const row = /^[›:>❯]?\s*(\d+)\. (.+) \(([yrad])\)$/u.exec(option.trim().replace(/\s+/g, " "));
    if (!row || Number(row[1]) !== i + 1 || labels[row[3]] !== row[2] || permissionChoices.some(c => c.key === row[3])) return null;
    permissionChoices.push({key:row[3], label:row[2]});
  }
  if (permissionChoices[0]?.key !== "y" || permissionChoices.at(-1)?.key !== "d") return null;
  const body = content.slice(0, first).join("\n").trim();
  return {heading, body, permissionChoices, approvalPanel:lines.slice(start).join("\n"),
    canAnswer:true, canAllow:Boolean(body) && !/\bview all\b/i.test(body), fields:[], choices:[], progress:"", details:"", collapsed:false, command:false};
}

export function questionView(viewport) {
  const lines = windowLines(viewport);
  const permission = permissionRequest(lines);
  if (permission) return permission;
  const index = questionFooterStart(lines);
  const footer = (index >= 0 ? lines.slice(index).join(" ") : lines.at(-1))?.trim() || "";
  const mcp = /^enter to submit \| esc to cancel$/i.test(footer);
  const command = /^Press enter to confirm or esc to cancel$/i.test(footer);
  if (!mcp && !command && !questionFooter.test(footer)) {
    const queue = lines.findLastIndex(row => queueHeader.test(row));
    const hint = lines.findIndex((row, i) => i > queue && /^\s*shift\+[←�] to answer\s*$/i.test(row));
    if (queue < 0 || hint < 0 || !/^\s*[?❓]?\s*\d+ questions?\b/u.test(lines[hint - 1])) return null;
    const history = lines.slice(0, queue);
    const printed = history.findLastIndex(row => /^\? \S/.test(row));
    const after = printed < 0 ? [] : history.slice(printed + 1);
    const working = after.findIndex(row => /^\S+ (?:Working|Thinking) \(/.test(row));
    const choices = working < 0 ? after : after.slice(0, working);
    // Only show the adjacent question. Other items may belong to earlier turns.
    const count = Number(/(\d+) questions?/.exec(lines[hint - 1])?.[1]);
    const adjacent = count === 1 && printed >= 0 && choices.every(row => !row.trim() || /^  /.test(row)) &&
      (working < 0 || after.slice(working + 1).every(row => !row.trim()));
    const body = adjacent ? [history[printed].slice(2), ...choices].join("\n").trim() : "";
    return followUp(body.split("\n"), true);
  }
  let start = lines.findLastIndex(line => mcp ? /^\s*Allow the\b/i.test(line) :
    command ? /^\s*Would you like to run the following command\?/i.test(line) : /^\s*Question \d+\/\d+\b/.test(line));
  if (start < 0 && questionFooter.test(footer)) {
    const queue = lines.findLastIndex(row => queueHeader.test(row));
    if (queue >= 0) start = queue + 1;
  }
  if (start < 0) return null;
  const content = lines.slice(start, index >= 0 ? index : -1);
  if (!mcp && !command) {
    const async = queueHeader.test(lines[start - 1] ?? "");
    const panel = content.map(row => row.trimEnd()).join("\n").replace(/^\n+|\n+$/g, "");
    const free = /^\s*[›:>❯]?\s*Type your answer(?: \(optional\))?\s*$/u.test(panel.split("\n").at(-1));
    const display = free ? panel.split("\n").slice(0, -1) : content;
    const form = followUp(display, false);
    const options = form.choices.length > 0 && form.choices.length <= 9 &&
      content.some(line => /^\s*[›:>❯]\s*\d+\./u.test(line));
    const custom = options && (async ? form.choices.at(-1) === "Other" :
      /^None of the above\s+Optionally, add details in notes/.test(form.choices.at(-1)));
    const selected = Number(/^\s*[›:>❯]\s*(\d+)\./mu.exec(panel)?.[1]);

    const enter = /\benter(?: to)? submit\b/i.test(footer);
    const reply = enter && ((free && !form.choices.length) || options) ?
      {panel, free, custom, options, async, selected} : null;
    return {...form, async, reply};
  }
  const firstChoice = content.findIndex(row => /^\s*[›:>❯]?\s*1\. (?:Allow\s+Run the tool and continue|Yes, proceed \(y\))\s*$/iu.test(row));
  const canAnswer = firstChoice >= 0 && (mcp || command && !/\bview all\b/i.test(content.join("\n")));
  const canAllow = canAnswer && (command || /^\s*[›:>❯]/u.test(content[firstChoice]));
  const visible = canAnswer ? content.slice(0, firstChoice) : content;
  let heading = visible.shift().trim();
  if (mcp) {
    while (!heading.endsWith("?") && visible[0]?.trim()) heading += " " + visible.shift().trim();
    if (!/^Allow the .+ MCP server to run tool .+\?$/i.test(heading)) return null;
  }
  const approvalPanel = lines.slice(start).join("\n");
  const fields = [];
  // Only split unambiguous one-line parameter labels. Preserve wrapped values.
  if (mcp) {
    for (const row of visible) {
      const field = /^\s*([\w.-]+):\s+(.*)$/.exec(row);
      if (field) fields.push({name: field[1], value: field[2]});
      else if (row.trim() && fields.length) fields.at(-1).value += "\n" + row.trim();
      else if (row.trim()) { fields.length = 0; break; }
    }
  }
  const body = fields.length ? "" : visible.join("\n").replace(/^\s*\n/, "").trimEnd();
  let details = "";
  if (mcp && /(?:\.\.\.|…)\s*$/m.test(visible.join("\n"))) {
    const tool = /Allow the (\S+) MCP server to run tool "([^"]+)"/.exec(heading);
    if (tool) {
      const marker = tool[1] + "." + tool[2] + "(";
      const history = lines.slice(0, start);
      while (history.length && (!history.at(-1).trim() || /^\s*Field \d+\/\d+(?: \(\d+ required unanswered\))?\s*$/.test(history.at(-1)))) history.pop();
      const end = history.at(-1);
      // The adjacent native tool item has a tree marker and indented continuations.
      // A matching name in earlier chat output is not the current request.
      if (end && /\}\)\s*$/.test(end)) {
        let index = history.length - 1;
        while (index > 0 && /^ {4,}\S/.test(history[index]) && !history[index].trimStart().startsWith("└ ")) index--;
        const first = history[index].trimStart().replace(/^(?:└ |[•◦] Calling )/u, "");
        if (first !== history[index].trimStart() && first.startsWith(marker))
          details = [first, ...history.slice(index + 1).map(row => row.trim())].join("\n");
      }
    }
  }
  return {body, heading, approvalPanel, fields, choices: [], progress: "", canAnswer, canAllow, details, collapsed: false, command};
}


// A lone "/" opens the Codex command menu. In "/ some text" the slash
// is a separate word, while "/status /tmp" has a command name.
export function isTerminalSlashCommand(text) {
  const input = text.trim();
  return input === "/" || /^\/[^/\s]+(?:\s|$)/u.test(input);
}

// Only a standalone chat message can be a terminal's free-text answer.
export function chatAnswerText(blocks) {
  const part = blocks?.length === 1 && blocks[0];
  if (!part || part.type !== "text" || part.visibility === "agent-only" || part.mentions?.length) return;
  const text = part.text;
  if (typeof text === "string" && text.trim() && !isTerminalSlashCommand(text) &&
      text.length <= 16000 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/u.test(text)) return text;
}
