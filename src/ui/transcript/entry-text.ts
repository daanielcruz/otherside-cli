import { resolve } from "node:path";
import { expandHome, homeShortened } from "@/kernel/std/fs/paths.ts";
import { formatImageRef } from "@/kernel/std/paste/ref.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { GeneratedImageMeta } from "@/kernel/std/types/message.ts";
import { osc8FileLink, osc8UrlLink } from "@/terminal-runtime/terminal/hyperlink-sequences.js";
import { terminalAllowsLinks } from "@/terminal-runtime/terminal/link-policy.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { safeContent, truncatePathMiddle } from "@/ui/transcript/tool-render/format.ts";

const URL_RE = /https?:\/\/[^\s)"'<>\\\u0000-\u001f]+/g;
const CODE_SPAN_OR_WORD_RE = /`([^`\n]+)`|[^\s`]+/g;
const WORD_RE = /\S+/g;
const WORD_EDGES_RE = /^([([{<"']*)(.*?)((?::\d+)*[.,;:!?)\]}>"']*)$/s;
// A path names a folder and a file with an extension; schemes, globs, `host:path`
// and network roots are not files on this machine.
const FILE_PATH_RE =
  /^(?!\/\/|www\.)[^\x00-\x1f\x7f:*?"<>|]*\/[^/\x00-\x1f\x7f:*?"<>|]*\.[a-z\d_-]*[a-z][a-z\d_-]*$/i;
const OPTION_FLAG_RE = /(?:^|\s)-/;

/** Every web address in the text as a link the terminal opens, still reading as itself. */
export function withUrlLinks(text: string): string {
  if (!terminalAllowsLinks()) return text;
  return text.replace(URL_RE, (url) => osc8UrlLink({ url, label: url }));
}

/**
 * Every file path in text as a link to the file it names, read against the session's
 * working directory and still reading as written. A path ends at whitespace, its
 * surrounding punctuation stays outside the link, and a code span keeps its backticks.
 */
export function withFilePathLinks(text: string): string {
  if (!terminalAllowsLinks()) return text;
  return text.replace(CODE_SPAN_OR_WORD_RE, (match, span: string | undefined) =>
    span === undefined ? linkPathWord(match) : `\`${linkCodeSpan(span)}\``,
  );
}

/** A code span's content, linked whole when it is one path (spaces included), else word by word. */
export function withCodeSpanPathLinks(span: string): string {
  if (!terminalAllowsLinks()) return span;
  return linkCodeSpan(span);
}

function linkCodeSpan(span: string): string {
  return isOnePath(span) ? fileLink(span) : span.replace(WORD_RE, linkPathWord);
}

/**
 * A span with spaces is one path only when it opens on a folder and no word before
 * its last is a path or an option of its own (`data/my report.csv`, not `cat a/b.csv`).
 */
function isOnePath(span: string): boolean {
  if (!FILE_PATH_RE.test(span)) return false;
  const words = span.split(/\s+/);
  if (words.length === 1) return true;
  return (
    (words[0] ?? "").includes("/") &&
    !OPTION_FLAG_RE.test(span) &&
    words.slice(0, -1).every((word) => !FILE_PATH_RE.test(word))
  );
}

function linkPathWord(word: string): string {
  const [, lead = "", path = "", trail = ""] = word.match(WORD_EDGES_RE) ?? [];
  return FILE_PATH_RE.test(path) ? lead + fileLink(path) + trail : word;
}

function fileLink(path: string): string {
  return osc8FileLink({ path: resolve(getTrackedCwd(), expandHome(path)), label: path });
}

const THINKING_HEADLINE_RE = /^\*\*(.+?)\*\*[ \t]*$/gm;

/**
 * Some providers write their reasoning as bold headline paragraphs (`**Doing X**`). A
 * whole line of bold outshines the dimmed block around it and reads as assistant text
 * that leaked in, so its markers come off and the line is spoken plainly. Emphasis
 * inside a sentence is the model's own and is left to render.
 */
export function demoteThinkingHeadlines(thinking: string): string {
  return thinking.replace(THINKING_HEADLINE_RE, "$1");
}

export type ImageRowData = Partial<
  Pick<GeneratedImageMeta, "imageRef" | "path" | "width" | "height" | "mediaType" | "transparent">
>;

/** Image anchors are presentation, never text to feed back through a sanitizer. */
export function imageRows(image: ImageRowData, width: number): string[] {
  const path = image.path === undefined ? undefined : safeContent(image.path).replace(/\n/g, " ");
  const link = (label: string): string =>
    path && terminalAllowsLinks() ? osc8FileLink({ path, label }) : label;
  const anchor = image.imageRef === undefined ? undefined : formatImageRef(image.imageRef);
  if (image.mediaType === undefined) {
    if (anchor) return wrapProse(link(anchor), width);
    if (path) return wrapProse(`[Image: source: ${link(path)}]`, width);
    return wrapProse("[Image]", width);
  }

  const pixels = image.width && image.height ? `${image.width}×${image.height} ` : "";
  const format = safeContent(image.mediaType.slice("image/".length).toUpperCase());
  const details = [`${pixels}${format}`];
  if (image.transparent) details.push("transparent");
  const prefix = anchor ? `${anchor} · ${details.join(" · ")} · ` : "";
  // Keep a long cache filename on one row, without clipping the link target.
  const remaining = width - stringWidth(prefix);
  const pathWidth = remaining >= 16 ? remaining : width;
  const label = path ? truncatePathMiddle(homeShortened(path), pathWidth) : "[Image]";
  const parts = [anchor ? link(anchor) : link(label), ...details];
  if (anchor && path) parts.push(link(label));
  return wrapProse(parts.join(" · "), width);
}
