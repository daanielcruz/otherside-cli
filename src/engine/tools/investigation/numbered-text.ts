import { extname } from "node:path";
import { z } from "zod";
import { estimateFileTokens } from "@/engine/session/compact/token-count.ts";
import { MAX_OUTPUT_TOKENS, tooManyTokensMessage } from "@/engine/tools/builtins/read/limits.ts";
import { type formatNumberedLines, requestedReadRange } from "@/engine/tools/builtins/read/read.ts";
import type { LineRange } from "@/engine/tools/builtins/read/state.ts";
import { ToolRefusal } from "./scope.ts";

const DEFAULT_LINES = 2000;

export const lineRange = {
  offset: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe("First line to read, counted from 1. Default 1."),
  limit: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe(`Most lines to read. Default ${DEFAULT_LINES}.`),
};

/** The lines a call asks for, a page of them when it names no limit. */
export function investigatedRange(args: { offset?: unknown; limit?: unknown }): LineRange {
  return { limit: DEFAULT_LINES, ...requestedReadRange(args) };
}

export function numberedText(
  name: string,
  range: LineRange,
  lines: ReturnType<typeof formatNumberedLines>,
): string {
  if (lines.rawContent.includes("\u0000")) throw new ToolRefusal(`${name} is a binary file.`);
  const tokens = estimateFileTokens(lines.rawContent, extname(name).slice(1));
  if (tokens > MAX_OUTPUT_TOKENS)
    throw new ToolRefusal(tooManyTokensMessage(tokens, MAX_OUTPUT_TOKENS, ""));
  if (lines.emitted === 0)
    return lines.totalLines === 0
      ? `${name} is empty.`
      : `${name} has ${lines.totalLines} lines; line ${range.startLine} is past its end.`;
  const lastLine = range.startLine + lines.emitted - 1;
  if (lastLine >= lines.totalLines) return lines.output;
  return `${lines.output}\n(lines ${range.startLine}-${lastLine} of ${lines.totalLines}; read on with offset ${lastLine + 1})`;
}
