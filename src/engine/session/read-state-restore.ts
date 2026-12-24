import { readFileSync, statSync } from "node:fs";
import { lastCompactionBoundaryIndex, type SessionRecord } from "@/engine/session/record/index.ts";
import {
  FILE_UNCHANGED_STUB,
  PARTIAL_VIEW_MARKER,
  requestedReadRange,
} from "@/engine/tools/builtins/read/read.ts";
import {
  clearReadStateForScope,
  type LineRange,
  MAIN_SCOPE,
  restoreReadState,
} from "@/engine/tools/builtins/read/state.ts";
import { readableResult } from "@/kernel/std/readable-result.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g;
const LINE_NUMBER_PREFIX = /^\s*\d+\t/;
const FIRST_LINE_NUMBER = /^\s*(\d+)\t/;
const PARTIAL_VIEW_NOTICE = `<system-reminder>${PARTIAL_VIEW_MARKER}`;
const NOTEBOOK_PATH = /\.ipynb$/i;
// Sessions saved while a Read without a limit stopped here never say that it did.
const FORMER_DEFAULT_LINES = 2000;

type FileView =
  | ({ tool: "Read"; path: string } & LineRange)
  | { tool: "Write"; path: string; content: string }
  | { tool: "Edit"; path: string };

/**
 * The main conversation has seen exactly the files its records show: a resume, a
 * rewind or a switch to another conversation counts those again and drops every other
 * view, so a Read is never answered from text the model no longer holds. What came
 * before the last compaction does not count, since only its summary is left. A ranged Read
 * restores as the range it showed; one cut short at the token limit restores as
 * cut short. The file on disk still has to match what the model saw.
 */
export function restoreReadStateFromRecords(records: readonly SessionRecord[]): void {
  clearReadStateForScope(MAIN_SCOPE);
  const views = new Map<string, FileView>();
  for (const record of records.slice(lastCompactionBoundaryIndex(records) + 1)) {
    if (record.type === "tool_call") {
      const view = fileViewOf(record.tool_name, record.args);
      if (view !== null) views.set(record.call_id, view);
      continue;
    }
    if (record.type !== "tool_result" || record.is_error) continue;
    const view = views.get(record.call_id);
    if (view === undefined) continue;
    const at = Date.parse(record.ts);
    if (view.tool === "Read") restoreRead(view, readableResult(record.result), at);
    else if (view.tool === "Write") restoreWrite(view.path, view.content, at);
    else restoreEdited(view.path, at);
  }
}

function fileViewOf(tool: string, args: unknown): FileView | null {
  if (!isRecord(args) || typeof args.file_path !== "string") return null;
  const path = args.file_path;
  if (tool === "Read") return { tool, path, ...requestedReadRange(args) };
  if (tool === "Write") {
    return typeof args.content === "string" ? { tool, path, content: args.content } : null;
  }
  return tool === "Edit" ? { tool, path } : null;
}

function restoreRead(view: { path: string } & LineRange, result: unknown, at: number): void {
  if (typeof result !== "string" || Number.isNaN(at)) return;
  if (result.startsWith(FILE_UNCHANGED_STUB)) return;
  const shown = result.replace(SYSTEM_REMINDER, "");
  const content = shown
    .split("\n")
    .map((line) => line.replace(LINE_NUMBER_PREFIX, ""))
    .join("\n")
    .trim();
  // A notebook Read always shows every cell, whatever range it was asked for.
  const range = NOTEBOOK_PATH.test(view.path) ? {} : shownRange(view, shown);
  restoreReadState(MAIN_SCOPE, view.path, {
    content,
    timestamp: at,
    ...range,
    ...(result.startsWith(PARTIAL_VIEW_NOTICE) ? { partialView: true } : {}),
  });
}

/**
 * The range a Read showed: it begins at its first numbered line, never before the
 * line its offset named. Sessions saved while offset counted the lines to skip
 * hold Reads that began one line past their offset; this keeps such a view from
 * claiming the line before it, or the top of a file it never showed.
 */
function shownRange(requested: LineRange, shown: string): LineRange {
  const firstNumbered = FIRST_LINE_NUMBER.exec(shown);
  const firstShownLine = firstNumbered === null ? requested.startLine : Number(firstNumbered[1]);
  const startLine = Math.max(requested.startLine, firstShownLine);
  if (requested.limit !== undefined) return { startLine, limit: requested.limit };
  const lines = shown.trim().split("\n").length;
  return lines === FORMER_DEFAULT_LINES ? { startLine, limit: lines } : { startLine };
}

function restoreWrite(path: string, content: string, at: number): void {
  if (Number.isNaN(at)) return;
  restoreReadState(MAIN_SCOPE, path, { content, timestamp: at });
}

/** An edit's record does not hold the resulting text, so the disk stands in for it until something else changes the file. */
function restoreEdited(path: string, at: number): void {
  try {
    const { mtimeMs } = statSync(path);
    if (Math.floor(mtimeMs) > at) return;
    restoreReadState(MAIN_SCOPE, path, { content: readFileSync(path, "utf8"), timestamp: mtimeMs });
  } catch {}
}
