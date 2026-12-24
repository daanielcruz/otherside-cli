import { pluralize } from "@/kernel/std/text/pluralize.ts";
import {
  EXPAND_OUTPUT_HINT,
  foldOutputRows,
  outputFoldHint,
  type TranscriptPresentation,
} from "@/ui/transcript/presentation.ts";
import {
  type OutputBox,
  wrapShellMessage,
  wrapShellOutput,
} from "@/ui/transcript/tool-render/format.ts";
import type { ToolPayload } from "@/ui/transcript/tool-render/types.ts";

export const BASH_ERROR_MAX_LINES = 10;

export const SANDBOX_VIOLATIONS_BLOCK_PATTERN =
  /\n?<sandbox_violations>[\s\S]*?<\/sandbox_violations>\n?/g;

const CWD_RESET_PATTERN = /(?:^|\n)(Shell cwd was reset to [^\n]*)$/;

export type BashPayload = Extract<ToolPayload, { kind: "bash" }>;

export interface BashPayloadPresentation {
  isNoOutput: boolean;
  isDoneLabel: boolean;
  cleanStderr: string;
  cleanStderrWithoutCwdReset: string;
  cwdResetText: string | null;
  bothStreamsEmpty: boolean;
}

export function removeSandboxViolationsBlock(output: string): string {
  return output.replace(SANDBOX_VIOLATIONS_BLOCK_PATTERN, "");
}

export function prepareBashPayload(payload: BashPayload): BashPayloadPresentation {
  const isNoOutput = payload.stdout === "(No output)";
  const isDoneLabel = payload.noOutputExpected === true && payload.stdout === "Done";
  const cleanStderr = removeSandboxViolationsBlock(payload.stderr);
  const cleanStderrWithoutCwdReset = cleanStderr.replace(CWD_RESET_PATTERN, "");
  const cwdResetMatch = cleanStderr.match(CWD_RESET_PATTERN);
  return {
    isNoOutput,
    isDoneLabel,
    cleanStderr,
    cleanStderrWithoutCwdReset,
    cwdResetText: cwdResetMatch ? (cwdResetMatch[1] ?? null) : null,
    bothStreamsEmpty:
      (payload.stdout.length === 0 || isNoOutput || isDoneLabel) &&
      cleanStderrWithoutCwdReset.trim().length === 0,
  };
}

export interface BashOutputRow {
  text: string;
  tone: "error" | "body" | "muted" | "warning";
  /** True when the row opens a block of its own instead of continuing the output. */
  startsBlock?: boolean;
}

export function bashOutputRows(
  payload: BashPayload,
  columns: number,
  isError: boolean,
  presentation: TranscriptPresentation = "compact",
  box: OutputBox = "tool",
): BashOutputRow[] {
  const prepared = prepareBashPayload(payload);
  return isError
    ? bashErrorRows(payload, prepared, columns, presentation)
    : bashSuccessRows(payload, prepared, columns, presentation, box);
}

function bashErrorRows(
  payload: BashPayload,
  presentation: BashPayloadPresentation,
  columns: number,
  mode: TranscriptPresentation,
): BashOutputRow[] {
  const rows: BashOutputRow[] = [];
  if (payload.exitCode > 0) {
    rows.push({ text: `Error: Exit code ${payload.exitCode}`, tone: "error" });
  }
  const stderrBody = presentation.cwdResetText
    ? presentation.cleanStderrWithoutCwdReset.trim()
    : presentation.cleanStderr.trim();
  if (stderrBody.length > 0) {
    for (const raw of wrapShellMessage(stderrBody, columns)) {
      rows.push({ text: raw, tone: "error" });
    }
  }
  const stdoutLines =
    presentation.isNoOutput || presentation.isDoneLabel
      ? []
      : wrapShellMessage(payload.stdout, columns);
  if (payload.stdout.length > 0 && stdoutLines.length > 0) {
    for (const raw of stdoutLines) rows.push({ text: raw, tone: "error" });
  }
  if (mode === "compact" && rows.length > BASH_ERROR_MAX_LINES) {
    const hidden = rows.length - BASH_ERROR_MAX_LINES;
    return [
      ...rows.slice(0, BASH_ERROR_MAX_LINES),
      { text: `… +${hidden} ${pluralize(hidden, "line")} ${EXPAND_OUTPUT_HINT}`, tone: "muted" },
    ];
  }
  return rows;
}

function bashSuccessRows(
  payload: BashPayload,
  presentation: BashPayloadPresentation,
  columns: number,
  mode: TranscriptPresentation,
  box: OutputBox,
): BashOutputRow[] {
  const rows: BashOutputRow[] = [];
  const expanded = mode !== "compact";
  const stdoutLines =
    presentation.isNoOutput || presentation.isDoneLabel
      ? [payload.stdout]
      : wrapShellOutput(payload.stdout, columns, !expanded, box);
  if (payload.stdout.length > 0) {
    const tone: BashOutputRow["tone"] =
      presentation.isNoOutput || presentation.isDoneLabel ? "muted" : "body";
    const folded = foldOutputRows(stdoutLines, { expanded });
    for (const raw of folded.visible) rows.push({ text: raw, tone });
    if (folded.hidden > 0) {
      rows.push({ text: outputFoldHint(folded.hidden), tone: "muted" });
    }
  }
  const stderrBody = presentation.cwdResetText
    ? presentation.cleanStderrWithoutCwdReset.trim()
    : presentation.cleanStderr;
  if (stderrBody.length > 0) {
    const stderrLines = wrapShellOutput(stderrBody, columns, !expanded, box);
    const folded = foldOutputRows(stderrLines, { expanded });
    for (const raw of folded.visible) {
      const isSandboxLine = raw.startsWith("[sandbox]") || raw.startsWith("  - ");
      rows.push({ text: raw, tone: isSandboxLine ? "warning" : "body" });
    }
    if (folded.hidden > 0) {
      rows.push({ text: outputFoldHint(folded.hidden), tone: "muted" });
    }
  }
  if (payload.exitCode > 0 && presentation.bothStreamsEmpty) {
    const exitText = payload.returnCodeInterpretation
      ? `Exit code ${payload.exitCode} · ${payload.returnCodeInterpretation}`
      : `Exit code ${payload.exitCode}`;
    rows.push({ text: exitText, tone: "error" });
  }
  // The reset is a statement about the shell, not a line of the command's output,
  // so it opens its own block wherever the surrounding rows leave it.
  if (presentation.cwdResetText) {
    rows.push({ text: presentation.cwdResetText, tone: "muted", startsBlock: true });
  }
  return rows;
}
