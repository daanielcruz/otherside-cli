import stripAnsi from "strip-ansi";
import { prettyJson } from "@/kernel/std/text/json-display.ts";
import { stringWidth } from "@/terminal-runtime";
import { cellRows } from "@/terminal-runtime/text/ansi-slice.js";
import { wrapBoxRows } from "@/terminal-runtime/text/line-fold.js";

const GRAPHEME_SEGMENTER = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function truncateToWidthNoEllipsis(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth <= 0) return "";
  let width = 0;
  let result = "";
  for (const { segment } of GRAPHEME_SEGMENTER.segment(text)) {
    const segWidth = stringWidth(segment);
    if (width + segWidth > maxWidth) break;
    result += segment;
    width += segWidth;
  }
  return result;
}

export function truncateToWidth(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth <= 1) return "…";
  return `${truncateToWidthNoEllipsis(text, maxWidth - 1)}…`;
}

export function truncateStartToWidth(text: string, maxWidth: number): string {
  if (stringWidth(text) <= maxWidth) return text;
  if (maxWidth <= 1) return "…";
  const segments = [...GRAPHEME_SEGMENTER.segment(text)];
  let width = 0;
  let startIdx = segments.length;
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i];
    if (!seg) continue;
    const segWidth = stringWidth(seg.segment);
    if (width + segWidth > maxWidth - 1) break;
    width += segWidth;
    startIdx = i;
  }
  return `…${segments
    .slice(startIdx)
    .map((s) => s.segment)
    .join("")}`;
}

export function truncatePathMiddle(path: string, maxLength: number): string {
  if (stringWidth(path) <= maxLength) return path;
  if (maxLength <= 0) return "…";
  if (maxLength < 5) return truncateToWidth(path, maxLength);
  const forwardSlash = path.lastIndexOf("/");
  const lastSlash = forwardSlash >= 0 ? forwardSlash : path.lastIndexOf("\\");
  const filename = lastSlash >= 0 ? path.slice(lastSlash) : path;
  const directory = lastSlash >= 0 ? path.slice(0, lastSlash) : "";
  const filenameWidth = stringWidth(filename);
  if (filenameWidth >= maxLength - 1) {
    return truncateStartToWidth(path, maxLength);
  }
  const availableForDir = maxLength - 1 - filenameWidth;
  const truncatedDir = truncateToWidthNoEllipsis(directory, availableForDir);
  return `${truncatedDir}…${filename}`;
}

// Collapse a string to one terminal-safe line: newlines/tabs/other C0 controls
// become a space and `\r\b\v\f`/DEL are dropped, so a raw `\r` or ESC in tool
// args can't corrupt the row or inject terminal sequences. Off the ANSI path —
// previews carry raw args, never styled output.
export function flattenForPreview(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch === "\r" || ch === "\b" || ch === "\v" || ch === "\f") continue;
    const code = ch.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? " " : ch;
  }
  return out;
}

export function clipFlat(s: string, max: number): string {
  const flat = flattenForPreview(s);
  const arr = [...flat];
  if (arr.length <= max) return flat;
  return `${arr.slice(0, Math.max(0, max - 1)).join("")}…`;
}

export function expandTabsForRender(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch === "\t") out += "    ";
    else if (ch === "\r" || ch === "\b" || ch === "\v" || ch === "\f") continue;
    else if (ch.charCodeAt(0) < 0x20) out += " ";
    else out += ch;
  }
  return out;
}

/** Untrusted content is sanitized before adding terminal presentation sequences. */
export function safeContent(text: string): string {
  return normalizeNewlines(stripAnsi(text))
    .split("\n")
    .map((line) => expandTabsForRender(line).replace(/[\x7f-\x9f]/g, ""))
    .join("\n");
}

export function countLines(content: string): number {
  if (content.length === 0) return 0;
  const parts = content.split("\n").length;
  return content.endsWith("\n") ? parts - 1 : parts;
}

export function normalizeNewlines(s: string): string {
  return s.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function trimMultiline(s: string, maxLines: number, maxChars: number): string {
  const all = s.trimEnd().split("\n");
  const total = all.length;
  const out: string[] = [];
  for (const line of all.slice(0, maxLines)) {
    const arr = [...line];
    out.push(arr.length > maxChars ? `${arr.slice(0, maxChars - 1).join("")}…` : line);
  }
  if (total > maxLines) {
    const remaining = total - maxLines;
    out.push(`… (${remaining} more line${remaining === 1 ? "" : "s"})`);
  }
  return out.join("\n");
}

export function oneLinePreview(s: string, max: number): string {
  return clipFlat(s, max);
}

export const JSON_FORMAT_MAX_LENGTH = 10_000;

export function formatMcpResultText(content: string): string {
  if (content.length > JSON_FORMAT_MAX_LENGTH) return content;
  return (
    formatJsonValue(content) ??
    content
      .split("\n")
      .map((line) => formatJsonValue(line) ?? line)
      .join("\n")
  );
}

function formatJsonValue(content: string): string | null {
  try {
    const value: unknown = JSON.parse(content);
    const compact = JSON.stringify(value);
    const normalized = (text: string): string => text.replaceAll("\\/", "/").replace(/\s+/g, "");
    if (normalized(content) !== normalized(compact)) return content;
    return prettyJson(value);
  } catch {
    return null;
  }
}

/**
 * Each line that is one JSON value, scalars included, redrawn as indented JSON with
 * its surrounding whitespace dropped. A line the redraw would change in substance (a
 * number past safe precision, a different numeric spelling) stays as written.
 */
export function tryFormatJsonContent(content: string): string {
  if (content.length > JSON_FORMAT_MAX_LENGTH) return content;
  return content
    .split("\n")
    .map((line) => formatJsonValue(line) ?? line)
    .join("\n");
}

/** The text without the whitespace-only lines before its first and after its last line of content. */
export function withoutBlankEdgeLines(content: string): string {
  const lines = content.split("\n");
  const isBlank = (line: string): boolean => line.trim() === "";
  const first = lines.findIndex((line) => !isBlank(line));
  if (first < 0) return "";
  const last = lines.findLastIndex((line) => !isBlank(line));
  return lines.slice(first, last + 1).join("\n");
}

// Tab-expand + drop the destructive control chars (\r\b\v\f), but PRESERVE the
// ESC (0x1b) so the <Ansi> renderer can parse shell colour sequences into
// styled spans. Other sub-0x20 controls still collapse to a space.
export function expandTabsPreservingAnsi(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch === "\t") out += "    ";
    else if (ch === "\r" || ch === "\b" || ch === "\v" || ch === "\f") continue;
    else if (ch === "\x1b") out += ch;
    else if (ch.charCodeAt(0) < 0x20) out += " ";
    else out += ch;
  }
  return out;
}

/** Cells a collapsed output preview, and a tool's whole output, leave free at the row's end. */
const OUTPUT_MARGIN = 10;
/** Cells a box that sits right under its row, outside any tool's result, leaves free. */
const ROW_BOX_MARGIN = 5;
const MIN_OUTPUT_COLUMNS = 10;

/**
 * Where command output sits: inside a tool call's result, whose box is the margin
 * narrower than the row, or straight under a shell command typed at the prompt.
 */
export type OutputBox = "tool" | "shell";

/**
 * One line of command output in a row `rowWidth` wide. A collapsed preview cuts it at
 * a fixed cell count, words included, and drops the blanks a cut leaves at a row's
 * end; output shown whole wraps it on words within its box.
 */
export function outputLineRows(
  line: string,
  rowWidth: number,
  collapsed: boolean,
  box: OutputBox = "tool",
): string[] {
  const cut = Math.max(rowWidth - OUTPUT_MARGIN, MIN_OUTPUT_COLUMNS);
  if (collapsed) return cellRows(line, cut).map((row) => row.trimEnd());
  return wrapBoxRows(line, box === "tool" ? cut : rowBoxColumns(rowWidth));
}

export function wrapShellOutput(
  text: string,
  width: number,
  collapsed: boolean,
  box: OutputBox,
): string[] {
  const lines = (collapsed ? text.trimEnd() : text.replace(/\n+$/, "")).split("\n");
  return lines.flatMap((raw) =>
    outputLineRows(expandTabsPreservingAnsi(raw), width, collapsed, box),
  );
}

function rowBoxColumns(rowWidth: number): number {
  return Math.max(rowWidth - ROW_BOX_MARGIN, MIN_OUTPUT_COLUMNS);
}

/** A failed command's message: a box right under its row, wrapped on words. */
export function wrapShellMessage(text: string, width: number): string[] {
  const columns = rowBoxColumns(width);
  return text
    .replace(/\n+$/, "")
    .split("\n")
    .flatMap((raw) => wrapBoxRows(expandTabsPreservingAnsi(raw), columns));
}

export function formatByteSize(bytes: number): string {
  const KB = 1024;
  const MB = KB * 1024;
  const GB = MB * 1024;
  if (bytes < KB) return `${bytes} B`;
  if (bytes < MB) return `${(bytes / KB).toFixed(1)} KB`;
  if (bytes < GB) return `${(bytes / MB).toFixed(1)} MB`;
  return `${(bytes / GB).toFixed(1)} GB`;
}

export function formatDurationMs(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return s === 0 ? `${m}m` : `${m}m ${s}s`;
}

export const MCP_WARNING_THRESHOLD_TOKENS = 10_000;
export const CHARS_PER_TOKEN = 4;

export function mcpSizeWarning(content: string): string | null {
  const estimatedTokens = Math.round(content.length / CHARS_PER_TOKEN);
  if (estimatedTokens <= MCP_WARNING_THRESHOLD_TOKENS) return null;
  const compact = `~${Math.round(estimatedTokens / 1000)}k`;
  return `⚠ Large MCP response (${compact} tokens), this can fill up context quickly`;
}
