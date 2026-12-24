import { stripVTControlCharacters } from "node:util";
import type { McpCallToolOptions, McpToolProgress } from "@/kernel/mcp/protocol/types.ts";
import type { ToolProgress, ToolProgressSink } from "@/kernel/std/types/events.ts";

/**
 * What a tool call made for a turn carries: the turn's signal, and the turn's
 * live output, where each progress report the server sends is shown.
 */
export function turnCallOptions(turn: {
  signal?: AbortSignal | undefined;
  progressSink?: ToolProgressSink | undefined;
}): McpCallToolOptions {
  const { signal, progressSink } = turn;
  if (progressSink === undefined) return { signal };
  return {
    signal,
    onProgress: (progress) => progressSink(progressReport(progress)),
  };
}

/**
 * One line for the turn's live output: the server's own words, followed by how
 * far along the call is when it says out of what. A report with a total also
 * carries its meter, which a detailed view draws as a bar.
 */
export function progressReport({ progress, total, message }: McpToolProgress): ToolProgress {
  const said = message === undefined ? "" : printable(message);
  if (total === undefined || total <= 0) {
    return { kind: "text", text: said || `Processing… ${progress}` };
  }
  const ratio = Math.min(1, Math.max(0, progress / total));
  const percent = `${Math.round(ratio * 100)}%`;
  return {
    kind: "text",
    text: said ? `${said} (${percent})` : percent,
    meter: { message: said, ratio },
  };
}

/** A server's text on one line, with nothing in it that could steer the terminal. */
function printable(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim();
}
