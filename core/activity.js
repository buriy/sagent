// Only project public terminal items. Raw response envelopes can contain hidden model data.
const previewLimit = 16000;
function preview(text) {
  if (typeof text !== "string") return "";
  return text.length <= previewLimit ? text : text.slice(0, previewLimit) + "\n… (" + (text.length - previewLimit) + " more characters)";
}
function duration(value) {
  return value ? Math.round(value.secs * 1000 + value.nanos / 1e6) : undefined;
}
function commandText(command) {
  if (!Array.isArray(command)) return preview(command);
  return preview(command.length === 3 && /^-[a-z]*c$/.test(command[1]) ? command[2] : command.join(" "));
}
function outputText(result) {
  if (typeof result === "string") return preview(result);
  return preview(result?.content?.filter(c => c.type === "text").map(c => c.text).join("\n"));
}
export function terminalActivity(event) {
  if (event.type !== "event_msg") return;
  const p = event.payload;
  const i = p.type === "item_completed" ? p.item : p.type === "thread_goal_updated" ? p : null;
  if (!i) return;
  let item, label, detail;
  const status = ["failed", "declined", "cancelled"].includes(i.status) || (typeof i.exit_code === "number" && i.exit_code !== 0) ? "failed" : "completed";
  switch (i.type) {
    case "CommandExecution": {
      const command = commandText(i.command);
      if (!command) return;
      const actions = (i.parsed_cmd || []).map(c => c.type === "read" ? "Read " + (c.name || c.path) :
        c.type === "search" ? "Search " + (c.query || c.cmd) : c.type === "list_files" ? "List " + (c.path || ".") : null);
      const explored = actions.length > 0 && actions.every(Boolean);
      label = explored ? "Explored · " + actions.join(" · ") : "Ran " + command.split("\n")[0];
      const aggregatedOutput = preview(i.aggregated_output);
      item = {type:"command", command, cwd:i.cwd || "", aggregatedOutput, description:preview(label),
        ...(i.exit_code != null && {exitCode:i.exit_code}), durationMs:duration(i.duration)};
      detail = command + (aggregatedOutput ? "\n\n" + aggregatedOutput : "");
      break;
    }
    case "McpToolCall": {
      label = "Called " + i.server + "." + i.tool;
      detail = outputText(i.result);
      item = {type:"tool", server:i.server, tool:i.tool, result:detail, durationMs:duration(i.duration)};
      break;
    }
    case "FileChange": {
      const changes = Object.entries(i.changes || {}).map(([path, c]) => ({
        path, kind:["add","delete"].includes(c.type) ? c.type : "update",
        diff:preview(c.unified_diff || c.content || ""), ...(c.move_path && {movePath:c.move_path}),
      }));
      label = "Edited " + changes.map(c => c.path).join(", ");
      item = {type:"fileChange", changes};
      detail = preview(changes.map(c => c.path + "\n" + c.diff).join("\n"));
      break;
    }
    case "ImageView": label = "Viewed " + i.path; item = {type:"imageView", path:i.path}; break;
    case "WebSearch": {
      const query = i.query || i.action?.query || i.action?.queries?.join(", ");
      if (!query) return;
      label = "Searched " + query; item = {type:"webSearch", queries:[query]}; break;
    }
    case "Plan":
      label = "Plan"; detail = preview(i.text); item = {type:"plan", text:detail}; break;
    case "Extension":
      if (i.kind !== "clock.sleep") return;
      label = Number.isFinite(i.durationMs) ? "Waited " + (i.durationMs / 1000) + "s" : "Waited";
      item = {type:"tool",server:"clock",tool:"sleep",durationMs:i.durationMs}; break;
    case "SubAgentActivity":
      label = "Agent " + (i.agent_path || "") + " · " + i.kind;
      item = {type:"tool",server:"Codex",tool:"agent",result:label}; detail = label; break;
    case "thread_goal_updated":
      label = "Goal updated"; detail = preview(i.goal?.objective);
      item = {type:"tool",server:"Codex",tool:"goal",result:detail}; break;
    case "ContextCompaction": label = "Compacted conversation"; item = {type:"compaction"}; break;
    default: return;
  }
  return {item, status, label:label.slice(0,240), detail:preview(detail)};
}

// Claude Code writes a tool call in an assistant row and its result in a later
// user row. `calls` keeps the pending calls by ID between rows and polls.
function claudePatch(result) {
  const hunks = Array.isArray(result?.structuredPatch) ? result.structuredPatch : [];
  return hunks.map(h => "@@ -" + h.oldStart + "," + h.oldLines + " +" + h.newStart + "," + h.newLines + " @@\n" +
    (h.lines || []).join("\n")).join("\n");
}
function resultText(block) {
  return typeof block.content === "string" ? block.content : outputText({content: block.content});
}
function claudeTool(call, block, result) {
  const input = call.input || {};
  const failed = block.is_error || result?.interrupted;
  const text = resultText(block);
  let item, label, detail;
  const mcp = /^mcp__(.+?)__(.+)$/.exec(call.name);
  switch (call.name) {
    case "Bash": {
      const command = preview(input.command);
      const aggregatedOutput = preview(result && typeof result === "object" ?
        [result.stdout, result.stderr].filter(Boolean).join("\n") : text);
      label = "Ran " + command.split("\n")[0];
      item = {type:"command", command, cwd:"", aggregatedOutput, description:preview(input.description || label),
        ...(failed && {exitCode:1})};
      detail = command + (aggregatedOutput ? "\n\n" + aggregatedOutput : "");
      break;
    }
    case "Read": case "Grep": case "Glob": case "LS": {
      const target = input.file_path || input.pattern || input.path || "";
      label = "Explored · " + (call.name === "Read" ? "Read " : "Search ") + target;
      item = {type:"command", command:call.name + " " + target, cwd:"", aggregatedOutput:"", description:preview(label)};
      break;
    }
    case "Edit": case "MultiEdit": case "Write": case "NotebookEdit": {
      const path = input.file_path || input.notebook_path || result?.filePath || "";
      const diff = preview(claudePatch(result) || (call.name === "Write" ? input.content : ""));
      label = "Edited " + path;
      item = {type:"fileChange", changes:[{path, kind:result?.type === "create" ? "add" : "update", diff}]};
      detail = preview(path + "\n" + diff);
      break;
    }
    case "WebSearch":
      if (!input.query) return;
      label = "Searched " + input.query; item = {type:"webSearch", queries:[input.query]}; break;
    case "Agent": case "Task":
      label = "Agent " + (input.description || input.subagent_type || "");
      detail = preview(text); item = {type:"tool", server:"Claude", tool:"agent", result:detail}; break;
    default:
      label = mcp ? "Called " + mcp[1] + "." + mcp[2] : "Called " + call.name;
      detail = preview(text);
      item = {type:"tool", server:mcp ? mcp[1] : "Claude", tool:mcp ? mcp[2] : call.name, result:detail};
  }
  return {item, status:failed ? "failed" : "completed", label:label.slice(0,240), detail:preview(detail)};
}

export function claudeActivities(row, calls) {
  if (row.isSidechain) return [];
  if (row.type === "system" && row.subtype === "compact_boundary") {
    const meta = row.compactMetadata || {};
    const detail = meta.preTokens ? meta.preTokens + " → " + meta.postTokens + " tokens" : "";
    return [{item:{type:"compaction"}, status:"completed", label:"Compacted conversation", detail}];
  }
  const content = row.message?.content;
  if (!Array.isArray(content)) return [];
  if (row.type === "assistant") {
    for (const block of content)
      if (block?.type === "tool_use" && block.id) calls[block.id] = {name:block.name, input:Object.fromEntries(Object.entries(block.input || {})
        .filter(([, value]) => typeof value === "string").map(([key, value]) => [key, preview(value)]))};
    return [];
  }
  if (row.type !== "user") return [];
  const activities = [];
  for (const block of content) {
    if (block?.type !== "tool_result" || !calls[block.tool_use_id]) continue;
    const call = calls[block.tool_use_id];
    delete calls[block.tool_use_id];
    const activity = claudeTool(call, block, row.toolUseResult);
    if (activity) activities.push(activity);
  }
  return activities;
}
