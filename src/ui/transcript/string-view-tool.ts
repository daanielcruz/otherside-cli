import { FOREGROUND_PROGRESS_THRESHOLD_MS } from "@/engine/background/tasks/background-controllers.ts";
import {
  tallyWorkflowProgress,
  workflowCountText,
} from "@/engine/background/workflows/runtime/store/progress.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { INTERRUPTED_FEEDBACK } from "@/engine/queue/runtime/interruption-text.ts";
import { get as getToolHandler } from "@/engine/tools/registry.ts";
import { isMcpToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { getDisplayPath } from "@/kernel/std/fs/paths.ts";
import { formatDuration, formatTokens } from "@/kernel/std/text/format.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import type { ToolProgressMeter } from "@/kernel/std/types/events.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { wrapBoxRows } from "@/terminal-runtime/text/line-fold.js";
import { PAUSE_GLYPH, TICK, workflowPanelStatus } from "@/ui/chrome/progress/glyphs.ts";
import { compactProgressBarParts, formatElapsed } from "@/ui/chrome/progress/index.ts";
import { isFinalWorkflowStatus } from "@/ui/chrome/progress/workflow-row.ts";
import { Color, Glyph, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import type { AgentChipDescriptor } from "@/ui/transcript/agent-chip-data.ts";
import { formatDurationMs } from "@/ui/transcript/agent-chip-data.ts";
import {
  foldOutputRows,
  outputFoldHint,
  type TranscriptPresentation,
  wrapOutputRows,
} from "@/ui/transcript/presentation.ts";
import {
  bashHeaderCommand,
  displayNameFor,
  displayRouteModelName,
  resolveArgBody,
  resolveArgSegments,
} from "@/ui/transcript/tool-render/args.ts";
import { renderDiffAnsiLines } from "@/ui/transcript/tool-render/diff.ts";
import {
  countLines,
  expandTabsForRender,
  type OutputBox,
} from "@/ui/transcript/tool-render/format.ts";
import { agentToolRouteLabel, formatHeadRows } from "@/ui/transcript/tool-render/head.ts";
import { resolveToolLabel } from "@/ui/transcript/tool-render/label.ts";
import { mcpOutputRows } from "@/ui/transcript/tool-render/mcp-output.ts";
import {
  isValidationFailureText,
  TOOL_USE_ERROR_TAG,
  VALIDATION_FAILURE_LABEL,
  WRITE_MAX_LINES_TO_RENDER,
} from "@/ui/transcript/tool-render/payload.ts";
import { bashOutputRows } from "@/ui/transcript/tool-render/shell-output.ts";
import {
  compactTitleLimit,
  toolTitleRows,
  WHOLE_TITLE,
} from "@/ui/transcript/tool-render/title.ts";
import type {
  ToolEntryData,
  ToolNestedEntry,
  ToolPayload,
  ToolStatus,
} from "@/ui/transcript/tool-render/types.ts";

const EOL = "\n";
const PROGRESS_MAX_LINES = 8;
const METER_BAR_WIDTH = 20;
const TERMINAL_CROSS = "✖";
const WORKFLOW_SUGGESTION = "/workflows";

type TextPayload = Extract<ToolPayload, { kind: "preview" | "progress" | "hint" }>;
type DiffPayload = Extract<ToolPayload, { kind: "diff" }>;
type WritePayload = Extract<ToolPayload, { kind: "write" }>;
type BashPayload = Extract<ToolPayload, { kind: "bash" }>;
type WorkflowPayload = Extract<ToolPayload, { kind: "workflow" }>;

export { TOOL_PULSE_INTERVAL_MS } from "@/ui/transcript/tool-render/head.ts";
export type { ToolEntryData, ToolNestedEntry } from "@/ui/transcript/tool-render/types.ts";

export function formatToolLines(
  data: ToolEntryData,
  width: number,
  presentation: TranscriptPresentation = "compact",
): string[] {
  const columns = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  if (presentation !== "detailed" && data.completionChip?.kind !== "backgrounded") {
    const chip = data.completionChip;
    if (chip) {
      const routeLabel =
        chip.taskKind === "agent" ? agentToolRouteLabel(data) : completionRouteLabel(chip);
      return formatCompletionChip(chip, { width: columns, presentation, routeLabel });
    }
  }

  const head = formatHeadRows(data, columns, presentation);
  if (head.length === 0) return [];
  if (data.isBackgrounded) {
    const label =
      data.name === "Bash"
        ? "Running in the background (↓ to manage)"
        : "Backgrounded agent (↓ to manage)";
    return [...head, ...gutterRows([muted(label)], false)];
  }

  const nested = formatNestedRows(data.nested ?? [], columns, presentation);
  const initializing =
    data.name === "Agent" && data.status === "running" && nested.length === 0
      ? gutterRows([muted("Initializing…")], false)
      : [];
  const hasBodyPrelude = nested.length > 0 || initializing.length > 0;
  const searchQuery =
    data.name === "WebSearch" && data.status === "running" && isRecord(data.args)
      ? data.args.query
      : null;
  const searchProgress: ToolPayload | null =
    typeof searchQuery === "string" && searchQuery.length > 0
      ? { kind: "progress", text: `Searching: ${searchQuery}` }
      : null;
  const payload = formatToolPayloadLines(
    data.payload ?? searchProgress,
    data.status,
    columns,
    presentation,
    hasBodyPrelude,
  );
  const runningBash =
    data.name === "Bash" && data.status === "running"
      ? formatBashRunningRows(data, hasBodyPrelude || payload.length > 0)
      : [];
  const runningMcp =
    isMcpToolName(data.name) && data.status === "running"
      ? formatMcpRunningRows(data, hasBodyPrelude || payload.length > 0)
      : [];
  const waitingBash =
    data.name === "Bash" && data.status === "queued" ? gutterRows([muted("Waiting…")], false) : [];
  const agentHint =
    data.name === "Agent" && data.status === "running" && showsProgress(data)
      ? gutterRows([muted(backgroundHintText())], true)
      : [];
  return [
    ...head,
    ...initializing,
    ...nested,
    ...payload,
    ...waitingBash,
    ...runningBash,
    ...runningMcp,
    ...agentHint,
  ];
}

function formatNestedRows(
  entries: readonly ToolNestedEntry[],
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const visible = entries.filter((entry) => nestedDisplayName(entry).length > 0);
  const folded = foldOutputRows(visible, {
    expanded: presentation === "detailed",
    edge: "end",
  });
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  const rows = folded.visible.flatMap((entry) => {
    const name = nestedDisplayName(entry);
    // In a compact presentation each nested call is one row of the list; a detailed one
    // shows every call whole.
    const limit =
      presentation === "compact"
        ? { ...compactTitleLimit(entry.toolName, entry.args), rows: 1 }
        : WHOLE_TITLE;
    return toolTitleRows(
      {
        head: renderTextWithStyles(name, { bold: true, color: Color.titleStrong }),
        headWidth: stringWidth(name),
        argument: nestedArgBody(entry, presentation),
        argumentStyle: { color: Color.toolBody },
      },
      bodyWidth,
      limit,
    );
  });
  const output = gutterRows(rows, false);
  if (folded.hidden > 0) {
    const plural = folded.hidden === 1 ? "use" : "uses";
    output.push(
      renderTextWithStyles(GUTTER_CONT, { color: Color.muted }) +
        muted(`+${folded.hidden} more tool ${plural} (ctrl+o to expand)`),
    );
  }
  return output;
}

function nestedDisplayName(entry: ToolNestedEntry): string {
  return resolveToolLabel({
    name: entry.toolName,
    args: entry.args,
    mcpIdentity: entry.mcpIdentity,
  });
}

function nestedArgBody(
  entry: ToolNestedEntry,
  presentation: TranscriptPresentation = "compact",
): string {
  if (entry.argumentLabel !== undefined) return entry.argumentLabel;
  const verbose = presentation !== "compact";
  const hooks = getToolHandler(entry.toolName)?.render;
  const segments = resolveArgSegments(hooks, entry.toolName, entry.args, { verbose });
  const bashCommand = entry.toolName === "Bash" ? bashHeaderCommand(entry.args) : null;
  return resolveArgBody({
    name: entry.toolName,
    bashCommand,
    argSegments: segments,
    verbose,
  });
}

export function formatToolPayloadLines(
  payload: ToolPayload | null,
  status: ToolStatus,
  width: number,
  presentation: TranscriptPresentation = "compact",
  suppressHead = false,
  box: OutputBox = "tool",
): string[] {
  if (payload?.kind === "image") {
    return mcpOutputRows({
      blocks: [{ type: "image", ...payload.image }],
      width,
      presentation,
      isError: status === "error",
      suppressHead,
    });
  }
  if (payload?.kind === "mcp" || (payload?.kind === "preview" && payload.linkUrls)) {
    const blocks =
      payload.kind === "mcp" ? payload.blocks : [{ type: "text" as const, text: payload.text }];
    return mcpOutputRows({
      blocks,
      width,
      presentation,
      isError: status === "error",
      suppressHead,
      ...(payload.kind === "mcp" && payload.warning ? { warning: payload.warning } : {}),
    });
  }
  if (payload?.kind === "diff") return diffPayloadRows(payload, width, suppressHead);
  if (payload?.kind === "write")
    return writePayloadRows(payload, width, presentation, suppressHead);
  if (payload?.kind === "bash")
    return bashPayloadRows(payload, status, width, presentation, suppressHead, box);
  if (payload?.kind === "interrupt") return interruptPayloadRows(suppressHead);
  if (payload?.kind === "workflow") return workflowPayloadRows(payload, suppressHead);
  if (payload?.kind === "progress" && payload.meter && presentation !== "compact") {
    return meterPayloadRows(payload.meter, width, suppressHead);
  }

  const logical = payloadRows(collapseValidationFailure(payload, presentation), status);
  if (logical.length === 0) return [];
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  const physical = logical.flatMap((row) => wrapOutputRows(row, bodyWidth));
  const folded = foldOutputRows(physical, { expanded: presentation !== "compact" });
  const output = gutterRows(folded.visible, suppressHead);
  if (folded.hidden > 0) {
    output.push(
      renderTextWithStyles(GUTTER_CONT, { color: Color.muted }) +
        muted(outputFoldHint(folded.hidden)),
    );
  }
  return output;
}

// A detailed view draws the share a tool reports as a bar under its words.
function meterPayloadRows(
  meter: ToolProgressMeter,
  width: number,
  suppressHead: boolean,
): string[] {
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  const bar = compactProgressBarParts(meter.ratio, { width: METER_BAR_WIDTH, geometric: false });
  const barRow =
    renderTextWithStyles(bar.filled, { color: Color.text }) +
    renderTextWithStyles(bar.empty, { color: Color.text, dim: true }) +
    muted(` ${bar.percentLabel}`);
  const messageRows = wrapOutputRows(meter.message, bodyWidth).map((row) => muted(row));
  return gutterRows([...messageRows, barRow], suppressHead);
}

function collapseValidationFailure(
  payload: ToolPayload | null,
  presentation: TranscriptPresentation,
): ToolPayload | null {
  if (presentation === "detailed") return payload;
  if (payload?.kind !== "preview" || !isValidationFailureText(payload.text)) return payload;
  return { kind: "preview", text: VALIDATION_FAILURE_LABEL };
}

export function formatBashRunningRows(data: ToolEntryData, suppressHead: boolean): string[] {
  const rows: string[] = [];
  if (data.payload === null) rows.push(...runningElapsedRows(data, suppressHead));
  if (data.readOnly !== true && data.backgroundable !== false && showsProgress(data)) {
    rows.push(...gutterRows([muted(backgroundHintText())], true));
  }
  return rows;
}

// A server's progress says nothing of the time, so the elapsed row follows it.
function formatMcpRunningRows(data: ToolEntryData, suppressHead: boolean): string[] {
  const rows = runningElapsedRows(data, suppressHead);
  if (data.readOnly !== true && data.backgroundable === true && showsProgress(data)) {
    rows.push(...gutterRows([muted(backgroundHintText())], true));
  }
  return rows;
}

function runningElapsedRows(data: ToolEntryData, suppressHead: boolean): string[] {
  const showElapsed = data.backgroundable === false || showsProgress(data);
  const elapsedSuffix = showElapsed ? ` (${formatElapsed(data.elapsedMs ?? 0)})` : "";
  return gutterRows([muted(`Running…${elapsedSuffix}`)], suppressHead);
}

function showsProgress(data: ToolEntryData): boolean {
  return (data.elapsedMs ?? 0) >= FOREGROUND_PROGRESS_THRESHOLD_MS;
}

function diffPayloadRows(payload: DiffPayload, columns: number, suppressHead: boolean): string[] {
  const diffWidth = Math.max(1, columns - stringWidth(GUTTER_CONT));
  const ansi = renderDiffAnsiLines(payload.fragment, diffWidth, payload.filePath);
  if (ansi) {
    const headGutter = suppressHead ? GUTTER_CONT : GUTTER_HEAD;
    const firstRow =
      renderTextWithStyles(headGutter, { color: Color.muted }) +
      renderTextWithStyles(payload.header ?? ansi.headerLines[0] ?? "", { color: Color.muted });
    const continuation = renderTextWithStyles(GUTTER_CONT, { color: Color.muted });
    return [firstRow, ...ansi.bodyLines.map((line) => continuation + line)];
  }

  return payload.fragment.split(EOL).map((row, index) => {
    let color = Color.muted;
    if (row.startsWith("+") && !row.startsWith("+++")) color = Color.success;
    else if (row.startsWith("-") && !row.startsWith("---")) color = Color.error;
    else if (row.startsWith("@@")) color = Color.highlight;
    const gutter = !suppressHead && index === 0 ? GUTTER_HEAD : GUTTER_CONT;
    return (
      renderTextWithStyles(gutter, { color: Color.muted }) + renderTextWithStyles(row, { color })
    );
  });
}

function writePayloadRows(
  payload: WritePayload,
  width: number,
  presentation: TranscriptPresentation,
  suppressHead: boolean,
): string[] {
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  const displayPath =
    presentation === "compact" ? getDisplayPath(payload.filePath) : payload.filePath;
  const lineUnit = payload.numLines === 1 ? "line" : "lines";
  const headerText =
    renderTextWithStyles("Wrote ", { color: Color.toolBody }) +
    renderTextWithStyles(String(payload.numLines), { bold: true, color: Color.toolBody }) +
    renderTextWithStyles(` ${lineUnit} to `, { color: Color.toolBody }) +
    renderTextWithStyles(displayPath, { bold: true, color: Color.toolBody });
  const rows: string[] = wrapBoxRows(headerText, bodyWidth);
  const allLines =
    payload.content.length > 0
      ? payload.content.split(EOL).slice(0, countLines(payload.content))
      : ["(No content)"];
  const digits = String(allLines.length).length;
  const maxLines = presentation === "compact" ? WRITE_MAX_LINES_TO_RENDER : allLines.length;
  const shown = allLines.slice(0, maxLines);
  for (let index = 0; index < shown.length; index++) {
    const rawLine = expandTabsForRender(shown[index] ?? "");
    const numPrefix = ` ${String(index + 1).padStart(digits)} `;
    const contPrefix = " ".repeat(numPrefix.length);
    const lineBudget = Math.max(1, bodyWidth - numPrefix.length);
    const wrapped = wrapOutputRows(rawLine, lineBudget);
    const pieces = wrapped.length > 0 ? wrapped : [""];
    for (let pieceIndex = 0; pieceIndex < pieces.length; pieceIndex++) {
      const pfx = pieceIndex === 0 ? numPrefix : contPrefix;
      rows.push(
        renderTextWithStyles(pfx, { color: Color.muted }) +
          renderTextWithStyles(pieces[pieceIndex] ?? "", { color: Color.toolBody }),
      );
    }
  }
  const hidden = allLines.length - shown.length;
  if (presentation === "compact" && hidden > 0) {
    rows.push(
      muted(
        `… +${hidden} ${pluralize(hidden, "line")}${payload.numLines > 0 ? " (ctrl+o to expand)" : ""}`,
      ),
    );
  }
  return gutterRows(rows, suppressHead);
}

function bashPayloadRows(
  payload: BashPayload,
  status: ToolStatus,
  width: number,
  presentation: TranscriptPresentation,
  suppressHead: boolean,
  box: OutputBox,
): string[] {
  const rows = bashOutputRows(payload, width, status === "error", presentation, box);
  if (rows.length === 0) return [];
  const headGutter = suppressHead ? GUTTER_CONT : GUTTER_HEAD;
  return rows.map((row, index) => {
    const gutter = index === 0 || row.startsBlock === true ? headGutter : GUTTER_CONT;
    const color =
      row.tone === "error"
        ? Color.error
        : row.tone === "warning"
          ? Color.warning
          : row.tone === "muted"
            ? Color.muted
            : Color.toolBody;
    return (
      renderTextWithStyles(gutter, { color: Color.muted }) +
      renderTextWithStyles(row.text, { color })
    );
  });
}

function interruptPayloadRows(suppressHead: boolean): string[] {
  const gutter = suppressHead ? GUTTER_CONT : GUTTER_HEAD;
  return [
    renderTextWithStyles(gutter, { color: Color.muted }) +
      renderTextWithStyles(INTERRUPTED_FEEDBACK, { color: Color.muted }),
  ];
}

function workflowPayloadRows(payload: WorkflowPayload, suppressHead: boolean): string[] {
  const gutter = suppressHead ? GUTTER_CONT : GUTTER_HEAD;
  const line = formatWorkflowStatusLine(payload.task);
  return [renderTextWithStyles(gutter, { color: Color.muted }) + line];
}

function formatWorkflowStatusLine(task: WorkflowTaskLifecycle): string {
  if (isFinalWorkflowStatus(task.status)) return workflowTerminalLine(task);
  if (task.status === "paused") {
    return (
      renderTextWithStyles(`${PAUSE_GLYPH} `, { color: Color.warning }) +
      muted("Paused · ") +
      renderTextWithStyles(WORKFLOW_SUGGESTION, { color: Color.primaryGlow }) +
      muted(" for details")
    );
  }
  if (!hasReportedAgents(task)) {
    return (
      muted("Running in background · ") +
      renderTextWithStyles(WORKFLOW_SUGGESTION, { color: Color.primaryGlow }) +
      muted(" to monitor and save")
    );
  }
  return (
    muted("Running in background · ") +
    renderTextWithStyles(WORKFLOW_SUGGESTION, { color: Color.primaryGlow }) +
    muted(" for details")
  );
}

function workflowTerminalLine(task: WorkflowTaskLifecycle): string {
  const isError = task.status === "failed" || task.status === "killed";
  const totalTokens = sumAgentTokens(task);
  const progress = tallyWorkflowProgress(task.workflowProgress, task.agentCount);
  const durationText =
    task.endedAt && task.startedAt ? ` in ${formatDuration(task.endedAt - task.startedAt)}` : "";
  let agentText = "";
  if (progress.skippedCount > 0)
    agentText = ` · ${workflowCountText(progress.done, progress.total, progress.skippedCount)}`;
  else if (progress.total > 0)
    agentText = ` · ${progress.total} ${pluralize(progress.total, "agent")}`;
  const tokensText = totalTokens > 0 ? ` · ${formatTokens(totalTokens)} tokens` : "";
  const glyph = isError ? TERMINAL_CROSS : TICK;
  const glyphColor = isError ? Color.error : Color.success;
  const label = terminalWorkflowLabel(task.status);
  return (
    renderTextWithStyles(`${glyph} `, { color: glyphColor }) +
    muted(`${label}${durationText}${agentText}${tokensText}`)
  );
}

function terminalWorkflowLabel(status: WorkflowTaskLifecycle["status"]): string {
  const panelStatus = workflowPanelStatus(status) ?? "done";
  return panelStatus.charAt(0).toUpperCase() + panelStatus.slice(1);
}

function hasReportedAgents(task: WorkflowTaskLifecycle): boolean {
  return task.workflowProgress.some((entry) => entry.type === "workflow_agent");
}

function sumAgentTokens(task: WorkflowTaskLifecycle): number {
  let totalTokens = 0;
  for (const entry of task.workflowProgress) {
    if (entry.type === "workflow_agent" && entry.tokens) totalTokens += entry.tokens;
  }
  return totalTokens === 0 ? task.totalTokens : totalTokens;
}

function payloadRows(payload: ToolPayload | null, status: ToolStatus): string[] {
  if (payload === null) return [];
  switch (payload.kind) {
    case "preview":
    case "progress":
    case "hint":
      return textPayloadRows(payload, status === "error");
    case "diff":
      return [renderTextWithStyles(payload.fragment, { color: Color.toolBody })];
    case "bash":
    case "mcp":
    case "image":
    case "write":
    case "interrupt":
    case "workflow":
      return [];
    case "findings":
      return payload.findings.flatMap((finding) => {
        const verdict =
          finding.verdict === "CONFIRMED"
            ? renderTextWithStyles(" CONFIRMED", { color: Color.error })
            : finding.verdict === "PLAUSIBLE"
              ? renderTextWithStyles(" PLAUSIBLE", { color: Color.warning })
              : "";
        const outcome = finding.outcome
          ? renderTextWithStyles(` [${finding.outcome}]`, { color: Color.muted })
          : "";
        return [
          renderTextWithStyles(`${finding.file}:${finding.line} — ${finding.summary}`, {
            color: Color.toolBody,
          }) +
            verdict +
            outcome,
          renderTextWithStyles(` ${finding.failure_scenario}`, { color: Color.muted }),
        ];
      });
  }
}

function textPayloadRows(payload: TextPayload, isError: boolean): string[] {
  const allRows = payload.text
    .replace(/\n+$/, "")
    .replace(/\n{3,}/g, "\n\n")
    .split(EOL);
  let rows = allRows;
  if (payload.kind === "progress" && allRows.length > PROGRESS_MAX_LINES) {
    const overflow = allRows.length - PROGRESS_MAX_LINES;
    rows = [...allRows.slice(overflow), `… +${overflow} lines`];
  }
  const color =
    payload.kind === "progress" || payload.kind === "hint"
      ? Color.muted
      : isError
        ? Color.error
        : Color.toolBody;
  return rows.map((row) => renderTextWithStyles(expandTabsForRender(row), { color }));
}

function formatCompletionChip(
  chip: AgentChipDescriptor,
  {
    width,
    presentation,
    routeLabel,
  }: { width: number; presentation: TranscriptPresentation; routeLabel: string },
): string[] {
  const label = chip.taskKind === "shell" ? "Background command" : "Agent";
  const fallbackName = chip.subagentType
    ? displayNameFor("Agent", { subagent_type: chip.subagentType })
    : label;
  const description = chip.description || fallbackName;
  const modelText = routeLabel ? ` ${routeLabel}` : "";
  const stats = completionStats(chip);
  const verb = chip.kind === "stopped" ? "was stopped" : chip.kind;
  const id = chip.kind === "stopped" ? ` #${chip.id}` : "";
  const headline = `${label} "${description}"${id}${modelText} ${verb}${stats ? ` ${stats}` : ""}`;
  const color =
    chip.kind === "failed"
      ? Color.error
      : chip.kind === "completed"
        ? Color.success
        : chip.kind === "running"
          ? Color.highlight
          : Color.muted;
  const rows = prefixWrappedRows(headline, width, `${Glyph.bullet} `, color, Color.text);
  if (chip.kind !== "failed" || !chip.reason) return rows;

  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  const reasonRows = wrapOutputRows(
    renderTextWithStyles(chip.reason.replace(TOOL_USE_ERROR_TAG, "$1"), { color: Color.error }),
    bodyWidth,
  );
  const folded = foldOutputRows(reasonRows, { expanded: presentation !== "compact" });
  rows.push(...gutterRows(folded.visible, false));
  if (folded.hidden > 0) {
    rows.push(
      renderTextWithStyles(GUTTER_CONT, { color: Color.muted }) +
        muted(outputFoldHint(folded.hidden)),
    );
  }
  return rows;
}

function completionRouteLabel(chip: AgentChipDescriptor): string {
  const route = chip.modelRoute ?? chip.producedRoute;
  if (route) return displayRouteModelName(route);
  return chip.model ?? chip.producedModel ?? "";
}

function completionStats(chip: AgentChipDescriptor): string {
  const parts: string[] = [];
  if (typeof chip.exitCode === "number") parts.push(`exit code ${chip.exitCode}`);
  if (typeof chip.toolUses === "number") {
    parts.push(`${chip.toolUses} tool use${chip.toolUses === 1 ? "" : "s"}`);
  }
  if (typeof chip.tokens === "number" && chip.tokens > 0) {
    parts.push(`${formatNumberCompact(chip.tokens)} tokens`);
  }
  if (typeof chip.durationMs === "number" && chip.durationMs > 0) {
    parts.push(formatDurationMs(chip.durationMs));
  }
  return parts.length > 0 ? `(${parts.join(" · ")})` : "";
}

function formatNumberCompact(value: number): string {
  if (value >= 1_000_000) return `${Math.round(value / 100_000) / 10}m`;
  if (value >= 1_000) return `${Math.round(value / 100) / 10}k`;
  return String(value);
}

function prefixWrappedRows(
  text: string,
  width: number,
  prefix: string,
  prefixColor: (typeof Color)[keyof typeof Color],
  bodyColor: (typeof Color)[keyof typeof Color],
): string[] {
  const bodyWidth = Math.max(1, width - stringWidth(prefix));
  const bodyStyles = bodyColor === undefined ? {} : { color: bodyColor };
  const prefixStyles =
    prefixColor === undefined ? { bold: true } : { color: prefixColor, bold: true };
  const body = wrapBoxRows(renderTextWithStyles(text, bodyStyles), bodyWidth);
  const styledPrefix = renderTextWithStyles(prefix, prefixStyles);
  const continuation = " ".repeat(stringWidth(prefix));
  return body.map((line, index) => `${index === 0 ? styledPrefix : continuation}${line}`);
}

function gutterRows(rows: readonly string[], suppressHead: boolean): string[] {
  return rows.map((row, index) => {
    const gutter = !suppressHead && index === 0 ? GUTTER_HEAD : GUTTER_CONT;
    return renderTextWithStyles(gutter, { color: Color.muted }) + row;
  });
}

function backgroundHintText(): string {
  return process.env.TMUX !== undefined
    ? "(ctrl+b ctrl+b (twice) to run in background)"
    : "(ctrl+b to run in background)";
}

function muted(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}
