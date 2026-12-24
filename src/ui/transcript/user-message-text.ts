import { stringWidth } from "@/terminal-runtime/text/cell-width.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { wrapPromptText } from "@/ui/input/prompt-text.ts";
import { Color, type ColorValue } from "@/ui/theme/theme.ts";

export const USER_MESSAGE_MAX_CHARS = 10_000;
export const USER_MESSAGE_HEAD_CHARS = 2_500;
export const USER_MESSAGE_TAIL_CHARS = 2_500;
export const USER_MESSAGE_PREFIX_WIDTH = 2;
export const USER_MESSAGE_RIGHT_PADDING = 1;

export interface FoldedUserMessage {
  head: string;
  tail: string;
  hiddenLines: number;
  hiddenChars: number;
}

export interface HiddenLinesDividerParts {
  leftRule: string;
  title: string;
  rightRule: string;
}

function takeFirstCodeUnitsSurrogateSafe(text: string, count: number): string {
  if (text.length <= count) return text;
  const code = text.charCodeAt(count - 1);
  const end = code >= 0xd800 && code <= 0xdbff ? count - 1 : count;
  return text.slice(0, end);
}

function takeLastCodeUnitsSurrogateSafe(text: string, count: number): string {
  if (text.length <= count) return text;
  const start = text.length - count;
  const code = text.charCodeAt(start);
  const safeStart = code >= 0xdc00 && code <= 0xdfff ? start + 1 : start;
  return text.slice(safeStart);
}

export function foldUserMessage(text: string): string | FoldedUserMessage {
  if (text.length <= USER_MESSAGE_MAX_CHARS) return text;
  const head = takeFirstCodeUnitsSurrogateSafe(text, USER_MESSAGE_HEAD_CHARS);
  const tail = takeLastCodeUnitsSurrogateSafe(text, USER_MESSAGE_TAIL_CHARS);
  const hiddenLines = countCharMatches(text, "\n", head.length) - countCharMatches(tail, "\n", 0);
  const hiddenChars = text.length - head.length - tail.length;
  return { head, tail, hiddenLines, hiddenChars };
}

export function hiddenLinesDividerParts(
  hiddenLines: number,
  width: number,
): HiddenLinesDividerParts {
  const unit = hiddenLines === 1 ? "line" : "lines";
  const title = `(${hiddenLines} ${unit} hidden)`;
  const effectiveWidth = Math.max(
    0,
    width - USER_MESSAGE_PREFIX_WIDTH - USER_MESSAGE_RIGHT_PADDING,
  );
  const titleWidth = stringWidth(title) + 2;
  const sideWidth = Math.max(0, effectiveWidth - titleWidth);
  if (sideWidth === 0) {
    return { leftRule: "", title, rightRule: "" };
  }
  const leftWidth = Math.min(4, sideWidth);
  const rightWidth = sideWidth - leftWidth;
  return {
    leftRule: `${"─".repeat(leftWidth)} `,
    title,
    rightRule: ` ${"─".repeat(rightWidth)}`,
  };
}

/**
 * Very long pasted messages collapse to a head + tail with a hidden-line count
 * so the transcript stays scannable.
 */
export function collapseLongUserMessage(text: string, width = 80): string {
  const folded = foldUserMessage(text);
  if (typeof folded === "string") return folded;
  const { leftRule, title, rightRule } = hiddenLinesDividerParts(folded.hiddenLines, width);
  return `${folded.head}\n${leftRule}${title}${rightRule}\n${folded.tail}`;
}

function countCharMatches(str: string, ch: string, start: number): number {
  let count = 0;
  let i = str.indexOf(ch, start);
  while (i !== -1) {
    count++;
    i = str.indexOf(ch, i + 1);
  }
  return count;
}

/** Wrap a user message body to the inner width left of the chevron gutter. */
export function userMessageLines(text: string, width: number): string[] {
  const inner = Math.max(1, width - USER_MESSAGE_PREFIX_WIDTH - USER_MESSAGE_RIGHT_PADDING);
  return wrapPromptText(text, inner);
}

/** One row of a user message: its prefix and words on the band that spans the row. */
export function userBandRow(
  line: string,
  prefix: string,
  width: number,
  prefixColor: ColorValue = Color.badgePrefix,
): string {
  const fill = Math.max(0, width - stringWidth(prefix) - stringWidth(line));
  const styledPrefix = renderTextWithStyles(prefix, {
    color: prefixColor,
    backgroundColor: Color.inverseBg,
  });
  const styledBody = renderTextWithStyles(line + " ".repeat(fill), {
    color: Color.queueText,
    backgroundColor: Color.inverseBg,
  });
  return styledPrefix + styledBody;
}
