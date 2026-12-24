import {
  type BackgroundTask,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import {
  activeTaskActionId,
  aggregateSubtreeProgress,
  visibleSubtreeActions,
} from "@/engine/background/tasks/progress.ts";
import { owningAgent } from "@/engine/background/tasks/session-work.ts";
import { windowFailureFromContent } from "@/engine/computer-use/failure.ts";
import { formatTokens } from "@/kernel/std/text/format.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { cellClip } from "@/terminal-runtime/text/cell-clip.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { agentPanelStatus, panelStatusColor } from "@/ui/chrome/progress/glyphs.ts";
import { Color, type ColorValue, Glyph } from "@/ui/theme/theme.ts";
import {
  expandTabsForRender,
  flattenForPreview,
  normalizeNewlines,
} from "@/ui/transcript/tool-render/format.ts";

const SHELL_OUTPUT_TAIL_LINES = 10;
const PROMPT_CLIP = 300;
const ERROR_CLIP = 400;
const COMMAND_CLIP = 280;
const LABEL_VALUE_GAP = 2;

/**
 * Task text shown on one row. Newlines, tabs, and other controls move the
 * terminal cursor without a row to account for them, so they become spaces.
 */
export function singleRowText(value: string): string {
  return flattenForPreview(value).replace(/ {2,}/g, " ").trim();
}

/** Prose wrapped to `width`, keeping its line breaks and expanding tabs per line. */
function proseRows(value: string, width: number): string[] {
  return normalizeNewlines(value)
    .split("\n")
    .flatMap((line) => wrapProse(expandTabsForRender(line), width));
}

interface DetailField {
  label: string;
  value: string;
  color: ColorValue;
}

/** How an agent is named wherever background work is listed. */
export function agentListLabel(agent: BackgroundTask): string {
  return singleRowText(agent.description ?? agent.agentName);
}

/**
 * Whose conversation started a shell or MCP call, when an agent's did; undefined
 * for the main conversation's own work and for agents, which list themselves.
 */
export function startedByText(
  task: BackgroundTask,
  tasks: readonly BackgroundTask[],
): string | undefined {
  if (task.kind === "agent" || task.ownerId === undefined) return undefined;
  const owner = owningAgent(task, tasks);
  return owner === undefined ? "agent" : `agent: ${agentListLabel(owner)}`;
}

/**
 * Label/value rows sharing one label column: the longest label plus a gap.
 * Values wrap inside the value column (see cellClip's row-width law) and
 * continuations align under the value.
 */
function labelValueRows(fields: DetailField[], contentWidth: number): string[] {
  const labelWidth = Math.max(...fields.map((field) => stringWidth(field.label))) + LABEL_VALUE_GAP;
  const valueWidth = Math.max(1, contentWidth - labelWidth);
  return fields.flatMap(({ label, value, color }) => {
    const [first = "", ...rest] = proseRows(value, valueWidth);
    const padding = " ".repeat(labelWidth - stringWidth(label));
    return [
      renderTextWithStyles(label, { bold: true, color: Color.text }) +
        padding +
        renderTextWithStyles(first, { color }),
      ...rest.map((row) => " ".repeat(labelWidth) + renderTextWithStyles(row, { color })),
    ];
  });
}

export function detailFooterHints(
  task: BackgroundTask,
  onForeground?: (task: BackgroundTask) => void,
): [string, string][] {
  const hints: [string, string][] = [
    ["←", "to go back"],
    ["Esc/Enter/Space", "to close"],
  ];
  if (task.kind === "agent" && onForeground) hints.push(["f", "foreground"]);
  if (task.status === "running") hints.push(["x", "to stop"]);
  return hints;
}

export function formatTaskSummary(task: BackgroundTask, now: number = Date.now()): string {
  const ms = task.endedAt ? task.endedAt - task.startedAt : now - task.startedAt;
  const elapsed = formatTaskDuration(ms);
  if (task.kind === "computer-use") return windowListLabel(task, elapsed);
  if (task.kind === "shell") return `${elapsed} · shell ${task.id}`;
  if (task.kind === "mcp") return `${elapsed} · MCP ${task.id}`;
  const byId = new Map(listBackgroundTasks().map((entry) => [entry.id, entry]));
  byId.set(task.id, task);
  const progress = aggregateSubtreeProgress(task.id, [...byId.values()]);
  const tokens = formatTokens(progress.tokenCount);
  return `${elapsed} · ${tokens} tokens · ${formatToolCount(progress.toolUses)}`;
}

export function formatTaskDuration(ms: number): string {
  if (ms < 1000) return "0s";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  let seconds = totalSec % 60;
  let minutes = Math.floor(totalSec / 60) % 60;
  let hours = Math.floor(totalSec / 3600) % 24;
  const days = Math.floor(totalSec / 86400);
  if (seconds === 60) {
    seconds = 0;
    minutes += 1;
  }
  if (minutes === 60) {
    minutes = 0;
    hours += 1;
  }
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  return `${minutes}m ${seconds}s`;
}

function formatToolCount(value: number): string {
  return `${value} tool${value === 1 ? "" : "s"}`;
}

function taskStatusLabel(status: BackgroundTask["status"]): string {
  const panelStatus = agentPanelStatus(status);
  if (!panelStatus) return "Running";
  return panelStatus.charAt(0).toUpperCase() + panelStatus.slice(1);
}

export function taskStatusColor(status: BackgroundTask["status"]) {
  const panelStatus = agentPanelStatus(status);
  return panelStatus ? panelStatusColor(panelStatus) : Color.muted;
}

export function agentDetailLines(task: BackgroundTask, contentWidth: number): string[] {
  const now = Date.now();
  const allTasks = listBackgroundTasks();
  const actions = visibleSubtreeActions(task, allTasks);
  const activeActionId = activeTaskActionId(task, actions);
  const title = `${task.agentName} ${Glyph.chevronThin.trimEnd()} ${singleRowText(task.description ?? "Local agent")}`;
  const lines: string[] = [
    renderTextWithStyles(cellClip(title, contentWidth), { color: Color.panelAccent, bold: true }),
  ];

  if (task.status === "running") {
    lines.push(renderTextWithStyles(formatTaskSummary(task, now), { color: Color.muted }));
  } else {
    lines.push(
      renderTextWithStyles(taskStatusLabel(task.status), {
        color: taskStatusColor(task.status),
      }) + renderTextWithStyles(` · ${formatTaskSummary(task, now)}`, { color: Color.muted }),
    );
  }

  if (task.status === "running" && actions.length > 0) {
    lines.push("");
    lines.push(renderTextWithStyles("Progress", { bold: true, color: Color.text }));
    for (const action of actions) {
      const active = action.id === activeActionId;
      const lineColor = active ? Color.panelAccent : Color.muted;
      const marker = active ? Glyph.chevronThin : "  ";
      const argsWidth = contentWidth - stringWidth(marker) - stringWidth(action.toolName) - 2;
      lines.push(
        renderTextWithStyles(marker, { color: lineColor }) +
          renderTextWithStyles(action.toolName, { color: lineColor, bold: active }) +
          renderTextWithStyles(`(${cellClip(singleRowText(action.argsLabel), argsWidth)})`, {
            color: lineColor,
          }),
      );
    }
  }

  if (task.prompt) {
    const display =
      task.prompt.length > PROMPT_CLIP
        ? `${task.prompt.substring(0, PROMPT_CLIP - 3)}…`
        : task.prompt;
    lines.push("");
    lines.push(renderTextWithStyles("Prompt", { bold: true, color: Color.text }));
    for (const line of proseRows(display, contentWidth)) {
      lines.push(renderTextWithStyles(line, { color: Color.text }));
    }
  }

  if (task.status === "error" && task.result) {
    const err = task.result.content.slice(0, ERROR_CLIP);
    lines.push("");
    lines.push(renderTextWithStyles("Error", { color: Color.error, bold: true }));
    for (const line of proseRows(err, contentWidth)) {
      lines.push(renderTextWithStyles(line, { color: Color.error }));
    }
  }

  return lines;
}

const windowPhases = new Map([
  ["authorized", "Authorized"],
  ["preflight", "Preparing"],
  ["observing", "Reading the window"],
  ["planning", "Planning the next action"],
  ["Checking this action…", "Checking this action…"],
  ["Action blocked by the safety check", "Action blocked by the safety check"],
  ["You declined this action", "You declined this action"],
  ["deciding", "Planning the next action"],
  ["waiting_context", "Waiting for your reply"],
  ["waiting_user", "Waiting for your approval"],
  ["acting", "Performing an action"],
  ["verifying", "Checking the result"],
]);

function windowProgress(task: BackgroundTask) {
  const [target, executor, phase, count] = (task.description ?? "").split(Glyph.divider);
  const app =
    phase && target && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target) ? target : "Unknown app";
  const model = task.route?.model ?? task.model ?? executor ?? "Unknown model";
  const actions =
    /^(\d+) actions?$/.exec(count ?? "")?.[1] ?? (phase === "authorized" ? "0" : undefined);
  let status = windowPhases.get(phase ?? "") ?? "Running";
  if (phase?.startsWith("Waiting for your approval:")) status = singleRowText(phase);
  if (task.status !== "running") {
    status = task.status === "completed" ? "Completed" : taskStatusLabel(task.status);
    if (windowFailureFromContent(task.result?.content) === "safety_stop")
      status = "Stopped for safety";
  }
  return { app, model: singleRowText(model), status, actions };
}

function windowListLabel(task: BackgroundTask, elapsed: string): string {
  const { app, model, status, actions } = windowProgress(task);
  const unit = actions === "1" ? "action" : "actions";
  const count = actions === undefined ? [] : [`${actions} ${unit}`];
  return [app, status, ...count, elapsed, model].join(Glyph.divider);
}

export function windowDetailLines(task: BackgroundTask, contentWidth: number): string[] {
  const { app, model, status, actions } = windowProgress(task);
  const elapsed = formatTaskDuration((task.endedAt ?? Date.now()) - task.startedAt);
  const fields: DetailField[] = [
    { label: "App:", value: app, color: Color.text },
    { label: "Status:", value: status, color: taskStatusColor(task.status) },
    { label: "Elapsed:", value: elapsed, color: Color.text },
    { label: "Actions:", value: actions ?? "Not reported", color: Color.text },
    { label: "Model:", value: model, color: Color.text },
  ];
  if (task.windowChecker)
    fields.push({ label: "Checker:", value: task.windowChecker.model, color: Color.text });
  return [
    renderTextWithStyles("Computer Use", { color: Color.panelAccent, bold: true }),
    "",
    ...labelValueRows(fields, contentWidth),
  ];
}

export function shellDetailLines(task: BackgroundTask, contentWidth: number): string[] {
  return outputTaskDetailLines(task, contentWidth, {
    title: "Shell details",
    subjectLabel: "Command:",
    subject: task.command ?? task.description ?? "",
  });
}

/** A background MCP tool call: which tool, how long, and the result once it settles. */
export function mcpDetailLines(task: BackgroundTask, contentWidth: number): string[] {
  return outputTaskDetailLines(task, contentWidth, {
    title: "MCP tool details",
    subjectLabel: "Tool:",
    subject: task.description ?? task.agentName,
  });
}

function outputTaskDetailLines(
  task: BackgroundTask,
  contentWidth: number,
  heading: { title: string; subjectLabel: string; subject: string },
): string[] {
  const command = heading.subject.slice(0, COMMAND_CLIP);
  const runtime = formatTaskDuration((task.endedAt ?? Date.now()) - task.startedAt);
  const exitCode = task.exitCode !== undefined ? ` (exit code: ${task.exitCode})` : "";
  const statusText = `${task.status}${exitCode}`;
  const output =
    task.status === "running" ? task.shellOutput : (task.result?.content ?? task.shellOutput);
  const outputLines = shellOutputLines(output);
  const fields: DetailField[] = [
    { label: "Status:", value: statusText, color: taskStatusColor(task.status) },
    { label: "Runtime:", value: runtime, color: Color.text },
  ];
  if (command.length > 0) {
    fields.push({ label: heading.subjectLabel, value: command, color: Color.text });
  }
  const owner = owningAgent(task, listBackgroundTasks());
  if (owner !== undefined) {
    fields.push({ label: "Agent:", value: agentListLabel(owner), color: Color.text });
  }
  const lines: string[] = [
    renderTextWithStyles(heading.title, { color: Color.panelAccent, bold: true }),
    "",
    ...labelValueRows(fields, contentWidth),
  ];
  lines.push("");
  lines.push(renderTextWithStyles("Output:", { bold: true, color: Color.text }));
  if (outputLines.length === 0) {
    lines.push(renderTextWithStyles("No output available", { color: Color.muted }));
  } else {
    const color = task.result?.isError ? Color.error : Color.text;
    for (const line of outputLines) {
      lines.push(
        renderTextWithStyles(cellClip(expandTabsForRender(line), contentWidth), { color }),
      );
    }
    lines.push(
      renderTextWithStyles(`Showing ${outputLines.length} lines`, {
        color: Color.muted,
        italic: true,
      }),
    );
  }
  return lines;
}

function shellOutputLines(content: string): string[] {
  if (!content) return [];
  const starts: number[] = [];
  let pos = content.length;
  for (let i = 0; i < SHELL_OUTPUT_TAIL_LINES && pos > 0; i++) {
    const prev = content.lastIndexOf("\n", pos - 1);
    starts.push(prev + 1);
    pos = prev;
  }
  starts.reverse();
  const rendered: string[] = [];
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (start === undefined) continue;
    const nextStart = starts[i + 1];
    const end = nextStart !== undefined ? nextStart - 1 : content.length;
    const line = content.slice(start, end);
    if (line.length > 0) rendered.push(line);
  }
  return rendered;
}
