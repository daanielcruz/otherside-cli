import {
  buildAgentSummary,
  buildAgentWaitingSummary,
  buildBashSummary,
  buildComputerUseSummary,
  buildMcpCallSummary,
  buildMonitorSummary,
  buildWorkflowSummary,
} from "@/engine/background/tasks/notification.ts";
import { goalVerdictHeadline, goalVerdictStats } from "@/engine/queue/runtime/goal-verdict.ts";
import {
  INTERRUPTED_FEEDBACK,
  isInterruptionMessage,
} from "@/engine/queue/runtime/interruption-text.ts";
import type { SkillProgressItem } from "@/engine/session/record/types.ts";
import { get as getSkill } from "@/engine/skills/registry.ts";
import { getDisplayPath } from "@/kernel/std/fs/paths.ts";
import {
  parseServerBuiltinToolSegments,
  type ServerBuiltinToolSegment,
} from "@/kernel/std/text/markdown.ts";
import type { GoalVerdict, GoalVerdictOutcome } from "@/kernel/std/types/goal-verdict.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color, type ColorValue, Glyph, GUTTER_CONT, GUTTER_HEAD } from "@/ui/theme/theme.ts";
import { formatDurationMs } from "@/ui/transcript/agent-chip-data.ts";
import { agentMessageLines } from "@/ui/transcript/agent-message-lines.ts";
import {
  demoteThinkingHeadlines,
  imageRows,
  withFilePathLinks,
  withUrlLinks,
} from "@/ui/transcript/entry-text.ts";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";
import { isMcpCallEntry, mcpCallGroupLines } from "@/ui/transcript/mcp-call-group.ts";
import { colorFor, prefixFor } from "@/ui/transcript/message-presentation.ts";
import {
  EXPAND_OUTPUT_HINT,
  foldOutputRows,
  readingOf,
  type TranscriptPresentation,
  wrapOutputRows,
} from "@/ui/transcript/presentation.ts";
import { buildSkillCompletionSummary } from "@/ui/transcript/records/skill-completion.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";
import {
  spokenEntryAttaches,
  spokenEntryLines,
  spokenTaskEntryLines,
} from "@/ui/transcript/spoken-lines.ts";
import { RATE_LIMIT_PATTERN } from "@/ui/transcript/stream/retry.ts";
import {
  formatBashRunningRows,
  formatToolLines,
  formatToolPayloadLines,
  type ToolEntryData,
} from "@/ui/transcript/string-view-tool.ts";
import { parseTaskNotice, type TaskNoticeData } from "@/ui/transcript/task-notice-data.ts";
import {
  bashHeaderCommand,
  displayNameFor,
  resolveArgBody,
  resolveArgSegments,
} from "@/ui/transcript/tool-render/args.ts";
import {
  compactTitleLimit,
  toolTitleRows,
  WHOLE_TITLE,
} from "@/ui/transcript/tool-render/title.ts";
import {
  foldUserMessage,
  hiddenLinesDividerParts,
  userBandRow,
  userMessageLines,
} from "@/ui/transcript/user-message-text.ts";

const ASSISTANT_GUTTER = `${Glyph.bullet} `;
const ASSISTANT_GUTTER_WIDTH = 2;
const COMPACT_API_ERROR_CHARS = 1_000;
const HIDDEN_SKILL_TOOLS = new Set(["ToolSearch"]);

/** Lay out a run of settled entries, each opening its own block unless it hugs the last. */
export function renderSettledEntries(
  width: number,
  entries: readonly SettledEntry[],
  presentation: TranscriptPresentation,
  precedingEntries: readonly SettledEntry[] = [],
): string[] {
  const columns = Math.max(1, width);
  const lines: string[] = [];
  let previous: SettledEntry | undefined;
  let groupedThrough = -1;
  for (const [index, entry] of entries.entries()) {
    if (index <= groupedThrough || !isPresented(entry, presentation)) continue;
    if (presentation === "compact" && isMcpCallEntry(entry)) {
      const group = [entry];
      for (let next = index + 1; next < entries.length; next++) {
        const call = entries[next];
        if (!isMcpCallEntry(call)) break;
        group.push(call);
      }
      groupedThrough = index + group.length - 1;
      lines.push("", ...mcpCallGroupLines(group, columns));
      previous = group.at(-1);
      continue;
    }
    if (entry.kind === "skill" && previous === undefined) {
      previous = precedingEntries.findLast((preceding) => isPresented(preceding, presentation));
    }
    const rendered = entryLines(entry, columns, presentation);
    if (rendered.length === 0) continue;
    if (!attachesToPreviousBlock(entry, presentation, previous)) lines.push("");
    lines.push(...rendered);
    previous = entry;
  }
  return lines;
}

function isPresented(entry: SettledEntry, presentation: TranscriptPresentation): boolean {
  if (entry.shownIn !== undefined && entry.shownIn !== readingOf(presentation)) return false;
  if (entry.kind === "voice_line") return presentation === "detailed";
  return entry.kind !== "thinking" || entry.detailOnly !== true || presentation === "detailed";
}

function attachesToPreviousBlock(
  entry: SettledEntry,
  presentation: TranscriptPresentation,
  previous?: SettledEntry,
): boolean {
  if (entry.kind === "command_output") return true;
  if (entry.kind === "spoken" || entry.kind === "spoken_task") {
    return spokenEntryAttaches(entry, presentation);
  }
  if (entry.kind === "system") return isInterruptionMessage(entry.text);
  if (entry.kind !== "skill" || previous?.kind !== "user" || entry.skillName === undefined) {
    return false;
  }
  if ((entry.progress?.length ?? 0) === 0 && entry.text.length > 0) return false;
  const command = /^\/([^\s]+)(?:\s|$)/.exec(previous.text.trim())?.[1]?.toLowerCase();
  if (command === undefined) return false;
  return command === entry.skillName.toLowerCase() || getSkill(command)?.name === entry.skillName;
}

export function entryLines(
  entry: SettledEntry,
  width: number,
  presentation: TranscriptPresentation = "compact",
): string[] {
  switch (entry.kind) {
    case "user":
      return userEntryLines(entry, width, presentation);
    case "assistant":
      return assistantEntryLines(entry, width, presentation);
    case "tool":
      if (presentation === "compact" && isMcpCallEntry(entry))
        return mcpCallGroupLines([entry], width);
      return formatToolLines(entry.data, width, presentation);
    case "thinking":
      return thinkingEntryLines(entry.text, width);
    case "system":
      return systemEntryLines(entry, width, presentation);
    case "api_error":
      return errorEntryLines(entry.text, width, ASSISTANT_GUTTER, presentation);
    case "bash_input":
      return bashInputEntryLines(entry, width, presentation);
    case "slash_error":
      return plainEntryLines(entry.text, width, `${Glyph.bullet} `, Color.warning, Color.warning);
    case "retry":
      return retryEntryLines(entry, width);
    case "command_output":
      return plainEntryLines(entry.text, width, GUTTER_HEAD, Color.muted, Color.muted);
    case "quota_gutter":
      return plainEntryLines(entry.text, width, GUTTER_HEAD, Color.error, Color.error);
    case "ask_answer":
      return askAnswerEntryLines(entry, width);
    case "task_notice":
      return taskNoticeEntryLines(entry, width);
    case "agent_message":
      return agentMessageLines(entry.message, width, presentation, entry.conversation);
    case "goal_status":
      return goalStatusEntryLines(entry.verdict, width, presentation);
    case "instructions_loaded":
      return instructionsLoadedEntryLines(entry.displayPath, width);
    case "voice_line":
      return voiceLineEntryLines(entry.speaker, entry.text, width);
    case "skill":
      return skillEntryLines(entry, width, presentation);
    case "compaction":
      return compactionEntryLines(entry, width);
    case "spoken":
      return spokenEntryLines(entry, width, presentation);
    case "spoken_task":
      return spokenTaskEntryLines(entry, width);
    case "compact_done":
      return plainEntryLines(
        entry.text,
        width,
        prefixFor("compact_done"),
        colorFor("compact_done"),
        Color.muted,
      );
  }
}

function thinkingEntryLines(text: string, width: number): string[] {
  const prefix = `${Glyph.therefore} `;
  const bodyWidth = Math.max(1, width - stringWidth(prefix));
  // Reasoning is written as markdown and is read as markdown: emphasis, code spans and
  // lists carry structure the model meant, and flattening the block into one dim
  // paragraph throws that away. Only the marker is italic; the body keeps its own
  // styling under the dimming, which is applied per row because the wrap reopens a
  // colour on each row it produces but never a dim.
  const body = renderMarkdownLines(demoteThinkingHeadlines(text.trim()), bodyWidth).map((line) =>
    renderTextWithStyles(line, { dim: true }),
  );
  return prefixBodyRows(prefix, { italic: true, dim: true }, body.length > 0 ? body : [""]);
}

function systemEntryLines(
  entry: Extract<SettledEntry, { kind: "system" }>,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  if (isInterruptionMessage(entry.text)) {
    const bodyWidth = Math.max(1, width - stringWidth(GUTTER_HEAD));
    const body = wrapOutputRows(INTERRUPTED_FEEDBACK, bodyWidth).map((line) =>
      renderTextWithStyles(line, { color: Color.muted, dim: true }),
    );
    return prefixBodyRows(GUTTER_HEAD, { color: Color.muted, dim: true }, body);
  }
  if (entry.isError) {
    return errorEntryLines(entry.text, width, `${Glyph.bullet} `, presentation);
  }
  if (entry.level !== undefined) {
    const tone = entry.level === "warning" ? Color.warning : Color.muted;
    return plainEntryLines(entry.text, width, `${Glyph.bullet} `, tone, tone);
  }
  return plainEntryLines(entry.text, width, Glyph.systemBullet, Color.system, Color.system);
}

function errorEntryLines(
  text: string,
  width: number,
  prefix: string,
  presentation: TranscriptPresentation,
): string[] {
  const trimmed = text.trim();
  const truncated = presentation === "compact" && trimmed.length > COMPACT_API_ERROR_CHARS;
  const body = truncated ? `${trimmed.slice(0, COMPACT_API_ERROR_CHARS)}…` : trimmed;
  // A provider error can carry the page that resolves it (an account to verify).
  const rows = plainEntryLines(withUrlLinks(body), width, prefix, Color.error, Color.error);
  if (truncated) {
    rows.push(
      ...plainEntryLines(
        EXPAND_OUTPUT_HINT,
        width,
        " ".repeat(stringWidth(prefix)),
        Color.muted,
        Color.muted,
      ),
    );
  }
  return rows;
}

function voiceLineEntryLines(speaker: string, text: string, width: number): string[] {
  const columns = Math.max(1, width);
  return `${speaker} (voice): ${text}`
    .replace(/\r\n/g, "\n")
    .split("\n")
    .flatMap((line) => wrapProse(line, columns))
    .map((row) => renderTextWithStyles(row, { color: Color.muted }));
}

function instructionsLoadedEntryLines(displayPath: string, width: number): string[] {
  const text =
    renderTextWithStyles("Loaded ", { dim: true }) +
    renderTextWithStyles(displayPath, { dim: true, bold: true });
  const prefix = `${Glyph.lozenge} `;
  const body = wrapProse(text, Math.max(1, width - stringWidth(prefix)));
  return prefixBodyRows(prefix, { dim: true }, body);
}

// The compaction mark always carries its restored-file list: it is the receipt of
// what survived the compact, not foldable tool output.
function compactionEntryLines(
  entry: Extract<SettledEntry, { kind: "compaction" }>,
  width: number,
): string[] {
  const color = entry.isError ? Color.error : colorFor("compaction");
  const rows = plainEntryLines(entry.text, width, prefixFor("compaction"), color, color);
  for (let index = 0; index < entry.filesRead.length; index++) {
    const file = entry.filesRead[index];
    if (!file) continue;
    const lineLabel = file.numLines === 1 ? "line" : "lines";
    rows.push(
      ...plainEntryLines(
        `Read ${getDisplayPath(file.path)} (${file.numLines} ${lineLabel})`,
        width,
        index === 0 ? GUTTER_HEAD : GUTTER_CONT,
        Color.muted,
        Color.muted,
      ),
    );
  }
  return rows;
}

function bashInputEntryLines(
  entry: Extract<SettledEntry, { kind: "bash_input" }>,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const prefix = renderTextWithStyles("! ", {
    color: Color.bashMode,
    backgroundColor: Color.bashInputBg,
  });
  const bodyWidth = Math.max(1, width - 2);
  const commandRows = wrapOutputRows(entry.text, bodyWidth);
  const command = (commandRows.length > 0 ? commandRows : [""]).map((line, index) => {
    const body = renderTextWithStyles(line, {
      color: Color.titleStrong,
      backgroundColor: Color.bashInputBg,
    });
    return `${index === 0 ? prefix : "  "}${body}`;
  });
  const payload = formatToolPayloadLines(
    entry.payload,
    entry.status,
    width,
    presentation,
    false,
    "shell",
  );
  // A command still running reads like a running Bash call: its elapsed time
  // until it prints, then the key that moves it to the background.
  const running =
    entry.elapsedMs !== undefined
      ? formatBashRunningRows(
          {
            name: "Bash",
            args: null,
            status: entry.status,
            payload: entry.payload,
            elapsedMs: entry.elapsedMs,
          },
          payload.length > 0,
        )
      : [];
  return [...command, ...payload, ...running];
}

function retryEntryLines(entry: Extract<SettledEntry, { kind: "retry" }>, width: number): string[] {
  const metadata = parseRetryMetadata(entry.input);
  const elapsedSeconds =
    metadata.startedAt > 0 ? Math.floor((Date.now() - metadata.startedAt) / 1_000) : 0;
  const remainingSeconds = Math.max(0, metadata.seconds - elapsedSeconds);
  const headline = RATE_LIMIT_PATTERN.test(entry.text) ? "Rate limited" : entry.text.slice(0, 200);
  const detail =
    remainingSeconds > 0
      ? `Retrying in ${remainingSeconds}s · attempt ${metadata.attempt}/${metadata.maxAttempts}`
      : `Retrying… · attempt ${metadata.attempt}/${metadata.maxAttempts}`;
  return [
    ...plainEntryLines(headline, width, GUTTER_HEAD, Color.error, Color.error),
    ...plainEntryLines(detail, width, GUTTER_CONT, Color.muted, Color.muted),
  ];
}

function parseRetryMetadata(input: string | undefined): {
  attempt: number;
  maxAttempts: number;
  seconds: number;
  startedAt: number;
} {
  if (input === undefined) return { attempt: 0, maxAttempts: 0, seconds: 0, startedAt: 0 };
  try {
    const parsed: unknown = JSON.parse(input);
    if (!isRecord(parsed)) return { attempt: 0, maxAttempts: 0, seconds: 0, startedAt: 0 };
    return {
      attempt: typeof parsed.attempt === "number" ? parsed.attempt : 0,
      maxAttempts: typeof parsed.maxAttempts === "number" ? parsed.maxAttempts : 0,
      seconds: typeof parsed.seconds === "number" ? parsed.seconds : 0,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
    };
  } catch {
    return { attempt: 0, maxAttempts: 0, seconds: 0, startedAt: 0 };
  }
}

function askAnswerEntryLines(
  entry: Extract<SettledEntry, { kind: "ask_answer" }>,
  width: number,
): string[] {
  if (!entry.payload || entry.payload.declined) {
    const label = entry.payload ? "User declined to answer questions" : entry.text;
    return plainEntryLines(label, width, `${Glyph.bullet} `, Color.text, Color.text);
  }

  const rows = plainEntryLines(
    "User answered Otherside's questions:",
    width,
    `${Glyph.bullet} `,
    Color.muted,
    undefined,
  );
  const branch = `  ${Glyph.boxSharpBottomLeft} `;
  const continuation = " ".repeat(stringWidth(branch));
  entry.payload.answers.forEach(({ question, answer }, index) => {
    rows.push(
      ...plainEntryLines(
        `· ${question} → ${answer}`,
        width,
        index === 0 ? branch : continuation,
        Color.muted,
        Color.muted,
      ),
    );
  });
  return rows;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const EVERY_AGENT_STOPPED_TEXT = "All background agents stopped";

function taskNoticeSummary(notice: TaskNoticeData): string {
  if (notice.taskKind === "computer-use")
    return buildComputerUseSummary(notice.status, notice.failure);
  const options = notice.error ? { error: notice.error } : {};
  if (notice.taskKind === "shell") {
    return buildBashSummary(notice.description, notice.status, {
      ...(notice.exitCode !== undefined ? { exitCode: notice.exitCode } : {}),
      ...(notice.stopCause !== undefined ? { stopCause: notice.stopCause } : {}),
    });
  }
  if (notice.taskKind === "monitor") {
    return buildMonitorSummary(notice.description, notice.status, {
      ...(notice.exitCode !== undefined ? { exitCode: notice.exitCode } : {}),
      producedOutput: notice.producedOutput === true,
    });
  }
  if (notice.taskKind === "workflow") {
    return buildWorkflowSummary(notice.description, notice.status, options);
  }
  if (notice.taskKind === "mcp") {
    return buildMcpCallSummary(notice.description, notice.status, {
      ...(notice.mcpFailure !== undefined ? { mcpFailure: notice.mcpFailure } : {}),
    });
  }
  if (notice.waitsOnOwnWork === true) return buildAgentWaitingSummary(notice.description);
  return buildAgentSummary(notice.description, notice.status, options);
}

function taskNoticeEntryLines(
  entry: Extract<SettledEntry, { kind: "task_notice" }>,
  width: number,
): string[] {
  const notice = parseTaskNotice(entry.text);
  if (!notice) {
    const color = entry.isError
      ? Color.error
      : /was stopped/.test(entry.text)
        ? Color.warning
        : /failed/.test(entry.text)
          ? Color.error
          : Color.success;
    return plainEntryLines(entry.text, width, `${Glyph.bullet} `, color, Color.text);
  }

  if (notice.everyAgentStopped === true) {
    return plainEntryLines(
      EVERY_AGENT_STOPPED_TEXT,
      width,
      `${Glyph.bullet} `,
      Color.error,
      Color.muted,
    );
  }
  let text = taskNoticeSummary(notice);
  if (notice.taskKind !== "shell" && notice.taskKind !== "monitor" && notice.durationMs > 0) {
    text += ` · ${formatDurationMs(notice.durationMs)}`;
  }
  if (notice.status === "killed" && notice.taskId) text += ` #${notice.taskId}`;
  const color =
    notice.status === "completed"
      ? Color.success
      : notice.status === "failed"
        ? Color.error
        : Color.warning;
  return [
    ...plainEntryLines(text, width, `${Glyph.bullet} `, color, Color.text),
    ...commandAnswerLines(notice, width),
  ];
}

/**
 * A slash command's fork answers under the line that says it finished: a command
 * that writes a report reads as its tally and report path, any other as its prose.
 */
function commandAnswerLines(notice: TaskNoticeData, width: number): string[] {
  if (notice.result === undefined) return [];
  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_HEAD));
  const summary = buildSkillCompletionSummary(notice.commandName, notice.result, false);
  const body =
    summary === null
      ? renderMarkdownLines(notice.result.trim(), bodyWidth)
      : wrapProse(
          renderTextWithStyles(withFilePathLinks(summary), { color: Color.text }),
          bodyWidth,
        );
  return prefixBodyRows(GUTTER_HEAD, { color: Color.muted }, body);
}

const GOAL_DETAIL_INDENT = "  ";

const GOAL_VERDICT_GLYPHS: Record<GoalVerdictOutcome, string> = {
  not_met: Glyph.circleLarge,
  met: Glyph.check,
  failed: Glyph.cross,
};

const GOAL_VERDICT_TONES: Record<GoalVerdictOutcome, { glyph: ColorValue; headline: ColorValue }> =
  {
    not_met: { glyph: Color.muted, headline: Color.muted },
    met: { glyph: Color.success, headline: Color.text },
    failed: { glyph: Color.error, headline: Color.error },
  };

/**
 * A goal check's row: the verdict, with what the goal spent once it ended. The
 * condition and the check's reason belong to the detailed reading, except why a
 * goal could not be achieved, which every reading shows.
 */
function goalStatusEntryLines(
  verdict: GoalVerdict,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const tone = GOAL_VERDICT_TONES[verdict.outcome];
  const stats = goalVerdictStats(verdict);
  const headline =
    renderTextWithStyles(goalVerdictHeadline(verdict), { color: tone.headline }) +
    (stats === null ? "" : renderTextWithStyles(` (${stats})`, { color: Color.muted }));
  const prefix = `${GOAL_VERDICT_GLYPHS[verdict.outcome]} `;
  const rows = prefixBodyRows(
    prefix,
    { color: tone.glyph },
    wrapProse(headline, Math.max(1, width - stringWidth(prefix))),
  );
  const details: string[] = [];
  const failed = verdict.outcome === "failed";
  if (failed && verdict.reason) details.push(verdict.reason);
  if (presentation !== "compact") {
    details.push(`Goal: ${verdict.condition}`);
    if (!failed && verdict.reason) details.push(`Reason: ${verdict.reason}`);
  }
  for (const detail of details) {
    rows.push(...plainEntryLines(detail, width, GOAL_DETAIL_INDENT, Color.muted, Color.muted));
  }
  return rows;
}

function skillEntryLines(
  entry: Extract<SettledEntry, { kind: "skill" }>,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const progress = entry.progress ?? [];
  if (progress.length === 0) {
    if (entry.text.length > 0) {
      return plainEntryLines(
        withFilePathLinks(entry.text),
        width,
        `${Glyph.bullet} `,
        entry.isError ? Color.error : Color.assistant,
        Color.text,
      );
    }
    if (entry.isActive !== true) return [];
    return plainEntryLines("Initializing…", width, GUTTER_HEAD, Color.muted, Color.muted);
  }

  const bodyWidth = Math.max(1, width - stringWidth(GUTTER_CONT));
  const rows = progress.flatMap((item) => skillProgressRows(item, bodyWidth, presentation));
  const folded = foldOutputRows(rows, {
    expanded: presentation === "detailed",
    edge: "end",
  });
  const output = folded.visible.map((row, index) => {
    const gutter = index === 0 ? GUTTER_HEAD : GUTTER_CONT;
    return renderTextWithStyles(gutter, { color: entry.isError ? Color.error : Color.muted }) + row;
  });
  if (folded.hidden > 0) {
    const plural = folded.hidden === 1 ? "use" : "uses";
    output.push(
      renderTextWithStyles(GUTTER_CONT, { color: Color.muted }) +
        renderTextWithStyles(`… +${folded.hidden} more tool ${plural} ${EXPAND_OUTPUT_HINT}`, {
          color: Color.muted,
        }),
    );
  }
  return output;
}

function skillProgressRows(
  item: SkillProgressItem,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  if (item.kind === "text") {
    const first = item.text
      .trim()
      .split("\n")
      .find((line) => line.trim().length > 0);
    return first
      ? wrapOutputRows(renderTextWithStyles(first.trim(), { color: Color.text }), width)
      : [];
  }
  if (HIDDEN_SKILL_TOOLS.has(item.toolName) || displayNameFor(item.toolName, item.args) === "") {
    return [];
  }
  const verbose = presentation !== "compact";
  const segments = resolveArgSegments(undefined, item.toolName, item.args, { verbose });
  const bashCommand = item.toolName === "Bash" ? bashHeaderCommand(item.args) : null;
  const args = resolveArgBody({
    name: item.toolName,
    bashCommand,
    argSegments: segments,
    verbose,
  });
  const color = item.status === "error" ? Color.error : Color.text;
  const rows = toolTitleRows(
    {
      head: renderTextWithStyles(item.toolName, { color }),
      headWidth: stringWidth(item.toolName),
      argument: args,
      argumentStyle: { color },
    },
    width,
    verbose ? WHOLE_TITLE : compactTitleLimit(item.toolName, item.args),
  );
  if (item.status === "running") {
    rows.push(renderTextWithStyles("Running…", { color: Color.muted }));
  }
  return rows;
}

function plainEntryLines(
  text: string,
  width: number,
  prefix: string,
  prefixColor: (typeof Color)[keyof typeof Color],
  bodyColor: (typeof Color)[keyof typeof Color],
): string[] {
  const bodyWidth = Math.max(1, width - stringWidth(prefix));
  const bodyStyles = bodyColor === undefined ? {} : { color: bodyColor };
  const prefixStyles = prefixColor === undefined ? {} : { color: prefixColor };
  const body = wrapProse(renderTextWithStyles(text, bodyStyles), bodyWidth);
  return prefixBodyRows(prefix, prefixStyles, body);
}

function prefixBodyRows(
  prefix: string,
  prefixStyles: Parameters<typeof renderTextWithStyles>[1],
  body: readonly string[],
): string[] {
  const styledPrefix = renderTextWithStyles(prefix, prefixStyles);
  const continuation = " ".repeat(stringWidth(prefix));
  return body.map((line, index) => `${index === 0 ? styledPrefix : continuation}${line}`);
}

function assistantEntryLines(
  entry: Extract<SettledEntry, { kind: "assistant" }>,
  width: number,
  presentation: TranscriptPresentation = "compact",
): string[] {
  const segments = parseServerBuiltinToolSegments(entry.text);
  if (segments.length === 1 && segments[0]?.kind === "text") {
    return assistantMarkdownSegmentLines(entry.text, width, entry.continuation === true);
  }
  const rows: string[] = [];
  let sawTool = false;
  for (const segment of segments) {
    if (segment.kind === "text") {
      if (segment.text.trim().length === 0) continue;
      const continuation = sawTool ? false : entry.continuation === true;
      const segmentRows = assistantMarkdownSegmentLines(segment.text, width, continuation);
      if (segmentRows.length === 0) continue;
      if (rows.length > 0) rows.push("");
      rows.push(...segmentRows);
      continue;
    }
    sawTool = true;
    const toolRows = formatToolLines(serverBuiltinToolEntryData(segment), width, presentation);
    if (toolRows.length === 0) continue;
    if (rows.length > 0) rows.push("");
    rows.push(...toolRows);
  }
  return rows;
}

function assistantMarkdownSegmentLines(
  text: string,
  width: number,
  continuation: boolean,
): string[] {
  const bodyWidth = Math.max(1, width - ASSISTANT_GUTTER_WIDTH);
  const body = renderMarkdownLines(text, bodyWidth);
  if (body.length === 0) return [];
  const indent = " ".repeat(ASSISTANT_GUTTER_WIDTH);
  const gutter = continuation
    ? indent
    : renderTextWithStyles(ASSISTANT_GUTTER, { color: Color.assistant });
  return body.map((line, index) => (index === 0 ? gutter : indent) + line);
}

function serverBuiltinToolEntryData(segment: ServerBuiltinToolSegment): ToolEntryData {
  const parsedArgs = parseBuiltinToolArgs(segment.rawInput);
  const normalizedName = normalizeBuiltinToolName(segment.rawName);
  const args = normalizeBuiltinToolArgs(normalizedName, parsedArgs);
  if (segment.status === "running" || segment.rawSummary === null) {
    return {
      name: normalizedName,
      args,
      status: "running",
      payload: { kind: "progress", text: "Executing on server…" },
    };
  }
  const preview = extractBuiltinToolSummaryText(segment.rawName, segment.rawSummary);
  return {
    name: normalizedName,
    args,
    status: "ok",
    payload: preview.length > 0 ? { kind: "preview", text: preview } : null,
  };
}

function normalizeBuiltinToolName(rawName: string): string {
  if (rawName === "webReader" || rawName === "web_reader") return "WebFetch";
  if (rawName === "web_search_prime" || rawName === "web_search") return "WebSearch";
  return rawName;
}

function parseBuiltinToolArgs(rawInput: string): Record<string, unknown> {
  if (rawInput.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(rawInput);
    if (isRecord(parsed)) return parsed;
  } catch {}
  return {};
}

function normalizeBuiltinToolArgs(
  normalizedName: string,
  parsedArgs: Record<string, unknown>,
): Record<string, unknown> {
  if (
    normalizedName === "WebSearch" &&
    typeof parsedArgs.query !== "string" &&
    typeof parsedArgs.search_query === "string"
  ) {
    return { ...parsedArgs, query: parsedArgs.search_query };
  }
  return parsedArgs;
}

function unescapeJsonStringFragment(fragment: string): string {
  try {
    return JSON.parse(`"${fragment}"`) as string;
  } catch {
    return fragment.replace(/\\"/g, '"').replace(/\\n/g, " ").replace(/\\\\/g, "\\");
  }
}

function extractBuiltinToolSummaryText(rawName: string, rawSummary: string): string {
  const titles = Array.from(rawSummary.matchAll(/"title":\s*"((?:\\.|[^"\\])*)"/g), (match) =>
    unescapeJsonStringFragment(match[1] ?? "").trim(),
  ).filter((title) => title.length > 0);
  const descriptions = Array.from(
    rawSummary.matchAll(/"description":\s*"((?:\\.|[^"\\])*)"/g),
    (match) => unescapeJsonStringFragment(match[1] ?? "").trim(),
  ).filter((desc) => desc.length > 0);

  if ((rawName === "webReader" || rawName === "web_reader") && titles.length > 0) {
    return descriptions[0] ? `${titles[0]} — ${descriptions[0]}` : (titles[0] ?? "");
  }
  if ((rawName === "web_search_prime" || rawName === "web_search") && titles.length > 0) {
    return titles.slice(0, 3).join(" · ");
  }
  const textMatch = /"text":\s*"((?:\\.|[^"\\])*)/.exec(rawSummary);
  if (textMatch?.[1] !== undefined) {
    const firstPass = unescapeJsonStringFragment(textMatch[1]);
    const secondPass = unescapeJsonStringFragment(firstPass.replace(/^"+/, ""));
    return secondPass
      .replace(/[*_`#]+/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  return rawSummary.replace(/\s+/g, " ").trim();
}

function renderUserTextRow(line: string, isFirst: boolean, width: number): string {
  return userBandRow(line, isFirst ? Glyph.chevron : "  ", width);
}

function renderHiddenLinesDividerRow(hiddenLines: number, width: number): string {
  const prefix = "  ";
  const { leftRule, title, rightRule } = hiddenLinesDividerParts(hiddenLines, width);
  const contentWidth = stringWidth(leftRule) + stringWidth(title) + stringWidth(rightRule);
  const fill = Math.max(0, width - stringWidth(prefix) - contentWidth);
  const styledPrefix = renderTextWithStyles(prefix, {
    color: Color.badgePrefix,
    backgroundColor: Color.inverseBg,
  });
  const styledLeft =
    leftRule.length > 0
      ? renderTextWithStyles(leftRule, {
          color: Color.subtle,
          backgroundColor: Color.inverseBg,
        })
      : "";
  const styledTitle = renderTextWithStyles(title, {
    color: Color.muted,
    backgroundColor: Color.inverseBg,
  });
  const styledRight = renderTextWithStyles(rightRule + " ".repeat(fill), {
    color: Color.subtle,
    backgroundColor: Color.inverseBg,
  });
  return styledPrefix + styledLeft + styledTitle + styledRight;
}

function userEntryLines(
  entry: Extract<SettledEntry, { kind: "user" }>,
  width: number,
  presentation: TranscriptPresentation,
): string[] {
  const folded = presentation === "detailed" ? entry.text : foldUserMessage(entry.text);
  const output: string[] = [];
  if (typeof folded === "string") {
    const rows = userMessageLines(folded, width);
    const displayRows = rows.length > 0 ? rows : [""];
    displayRows.forEach((line, index) => {
      output.push(renderUserTextRow(line, index === 0, width));
    });
  } else {
    const headRows = userMessageLines(folded.head, width);
    const tailRows = userMessageLines(folded.tail, width);
    const displayHead = headRows.length > 0 ? headRows : [""];
    displayHead.forEach((line, index) => {
      output.push(renderUserTextRow(line, index === 0, width));
    });
    output.push(renderHiddenLinesDividerRow(folded.hiddenLines, width));
    for (const line of tailRows) {
      output.push(renderUserTextRow(line, false, width));
    }
  }
  const images = entry.images ?? [];
  images.forEach((image, index) => {
    const prefix = index === 0 ? GUTTER_HEAD : GUTTER_CONT;
    const bodyWidth = Math.max(1, width - stringWidth(prefix));
    const rows = imageRows(
      {
        imageRef: image.id ?? index + 1,
        ...(image.localPath ? { path: image.localPath } : {}),
      },
      bodyWidth,
    );
    output.push(
      ...prefixBodyRows(
        prefix,
        { color: Color.muted },
        rows.map((row) => renderTextWithStyles(row, { color: Color.text })),
      ),
    );
  });
  if (entry.anchor && !isUuid(entry.anchor)) {
    output.push(...plainEntryLines(entry.anchor, width, GUTTER_HEAD, Color.muted, Color.muted));
  }
  return output;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isUuid(value: string): boolean {
  return UUID_RE.test(value);
}
