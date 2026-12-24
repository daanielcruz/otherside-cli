import { eastAsianWidth } from "get-east-asian-width";
import { sharedGraphemeSegmenter } from "@/kernel/std/intl.ts";
import { ESC } from "@/terminal-runtime/terminal/ansi-control.js";
import {
  cursorForward,
  ERASE_LINE,
  repeatPreviousCell,
} from "@/terminal-runtime/terminal/control-sequences.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";

// A run owns all of its styling. Reject the whole row on any other control,
// including hyperlinks, backgrounds, partial resets and nested attributes.
const TEXT = /[^\x1b]+/.source;
const WEIGHT = `${ESC}\\[[12]m${TEXT}${ESC}\\[22m`;
const FOREGROUND = /\x1b\[38;5;(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)m/.source;
const RUN = new RegExp(`${FOREGROUND}(?:${WEIGHT}|${TEXT})${ESC}\\[39m|${WEIGHT}|${TEXT}`, "guy");

function closedRuns(row: string): string[] | undefined {
  if (/[\p{C}\p{M}\p{Emoji_Modifier}]/u.test(row.replaceAll(ESC, ""))) return;
  const runs = row.match(RUN);
  return runs?.join("") === row ? runs : undefined;
}

export function rewriteRow(
  previous: string | undefined,
  next: string,
  emitText: (text: string) => string = (text) => text,
): string {
  if (!previous || !next.includes(ESC)) return ERASE_LINE + emitText(next);
  if (previous.at(-1) !== next.at(-1)) return ERASE_LINE + emitText(encodeClearedRow(next));
  const after = closedRuns(next);
  if (!after) return ERASE_LINE + emitText(next);
  const before = closedRuns(previous);
  if (!before) return ERASE_LINE + emitText(next);

  let end = next.length;
  while (before.length && after.length && before.at(-1) === after.at(-1)) {
    before.pop();
    end -= after.pop()!.length;
  }
  if (end === next.length) {
    const counter = rewriteCounter(before, after);
    if (counter === null) return ERASE_LINE + emitText(next);
    if (counter) return emitText(counter);
    return ERASE_LINE + emitText(mergeStyles(skipPadding(after)));
  }

  const prefix = next.slice(0, end);
  const width = prefixWidth(next, prefix);
  if (!width || width !== prefixWidth(previous, before.join(""))) {
    return ERASE_LINE + emitText(next);
  }
  // Rewrites start at column zero. One proven cell fits even after a width cut.
  const encoded = mergeStyles(prefix);
  if (width === 1) return encoded;

  // Each proven cell is one UTF-16 unit. Resume only at an explicit style
  // opening, and compare after merging since the cut may cost another SGR.
  const start = after.findIndex((run, index) => run !== before[index]);
  if (start <= 0 || !after[start]!.startsWith(ESC)) return emitText(encoded);
  const shared = after.slice(0, start).join("");
  const partial =
    cursorForward(stripAnsi(shared).length) + mergeStyles(prefix.slice(shared.length));
  return emitText(Buffer.byteLength(partial) < Buffer.byteLength(encoded) ? partial : encoded);
}

const COUNTER = /^(\x1b\[[12]m)(\d+)([^\d\x1b][^\x1b]*)\x1b\[22m$/;

// A null result requires literal replay; undefined allows normal cleared-row encoding.
function rewriteCounter(
  before: readonly string[],
  after: readonly string[],
): string | null | undefined {
  const gap = after.at(-2);
  const oldGap = before.at(-2);
  if (!gap || !oldGap || !/^ {6,}$/.test(gap) || !/^ {6,}$/.test(oldGap)) return;
  // A shrinking number would leave a styled digit behind in the wider gap.
  if (gap.length > oldGap.length) return;
  const old = COUNTER.exec(before.at(-1)!);
  const next = COUNTER.exec(after.at(-1)!);
  if (!old || !next || old[1] !== next[1] || old[3] !== next[3]) return;
  if (oldGap.length + old[2]!.length !== gap.length + next[2]!.length) return;
  const prefix = after.slice(0, -2);
  if (prefix.join("") !== before.slice(0, -2).join("")) return;

  // Let the terminal advance through any ambiguous glyphs. Only jump across
  // unchanged printable ASCII and the unstyled remainder of the gap.
  const anchor = prefix.findLastIndex((run) => /[^\x00-\x7f]/.test(run)) + 1;
  const leading = prefix.slice(0, anchor).join("");
  // Across and within runs alike, a combined grapheme can leave the cursor
  // at a different column on replay. Never jump from an uncertain boundary.
  if (leading) {
    for (const { segment } of sharedGraphemeSegmenter().segment(stripAnsi(leading))) {
      if (!isSingleCell(segment)) return null;
    }
  }
  const skip = stripAnsi(prefix.slice(anchor).join("")).length + gap.length;
  return leading + cursorForward(skip) + next[1] + next[2] + `${ESC}[22m`;
}

function isSingleCell(segment: string): boolean {
  if (segment.length !== 1) return false;
  const code = segment.charCodeAt(0);
  if (code >= 0x20 && code <= 0x7e) return true;
  if (/[\p{Emoji_Presentation}\p{Default_Ignorable_Code_Point}]/u.test(segment)) return false;
  return stringWidth(segment) === 1;
}

function prefixWidth(row: string, prefix: string): number | undefined {
  const end = stripAnsi(prefix).length;
  // Segment the whole row so a style boundary cannot split a grapheme. Prove each
  // cell separately: a wide glyph and a zero-width glyph can cancel in a sum.
  for (const { index, segment } of sharedGraphemeSegmenter().segment(stripAnsi(row))) {
    if (index === end) return end;
    if (!isSingleCell(segment)) return;
    const code = segment.charCodeAt(0);
    if (code <= 0x7e) continue;
    if (/\p{Emoji}/u.test(segment) || eastAsianWidth(code, { ambiguousAsWide: true }) !== 1) return;
  }
}

function mergeStyles(row: string): string {
  return (
    row
      // Removing the last SGR between two runs must not join their graphemes.
      .replace(/(\x1b\[[12]m)([^\x1b]+)\x1b\[22m\1(?=[ -~])/g, "$1$2")
      .replace(/(\x1b\[38;5;\d+m)([^\x1b]+)\x1b\[39m\1(?=[ -~])/g, "$1$2")
      .replace(/\x1b\[39m(?=\x1b\[38;5;)/g, "")
      .replace(/\x1b\[22m\x1b\[39m/g, `${ESC}[22;39m`)
      .replace(/\x1b\[(38;5;\d+)m\x1b\[([12])m/g, `${ESC}[$2;$1m`)
  );
}

const RULE = `(${FOREGROUND})(─+)${ESC}\\[39m`;
const LOWER_RULE = new RegExp(`^${RULE}$`);
const UPPER_RULE = new RegExp(
  `^${RULE}(?: ${FOREGROUND}${ESC}\\[1m[A-Za-z]+${ESC}\\[22m${ESC}\\[39m \\1─${ESC}\\[39m)?$`,
);

/** Only the paired full-width rules around an empty insertion row are known
 * layout. The caller owns a fresh live buffer and must keep wrapping off. */
export function encodeLiveDividers(live: string[], caretRow: number, width: number): void {
  if (live[caretRow - 2] !== "" || live[caretRow] !== "❯\u00a0 ") return;
  const upper = live[caretRow - 1] ?? "";
  const lower = live[caretRow + 1] ?? "";
  const bottom = LOWER_RULE.exec(lower);
  if (!bottom || bottom[2]!.length !== width) return;
  const top = UPPER_RULE.exec(upper);
  if (!top || top[1] !== bottom[1] || stripAnsi(upper).length !== width) return;
  live[caretRow - 1] = upper.replace(top[2]!, repeatedRule);
  live[caretRow + 1] = lower.replace(bottom[2]!, repeatedRule);
}

function repeatedRule(stroke: string): string {
  const encoded = "─" + repeatPreviousCell(stroke.length - 1);
  return Buffer.byteLength(encoded) < Buffer.byteLength(stroke) ? encoded : stroke;
}

const INDENTED_INK = new RegExp(`^( {6,})(${FOREGROUND})([ -~]+)${ESC}\\[39m$`);
const RESET_INK = `${ESC}[39m`;

/** Only on an erased, synchronous surface. Between equal foregrounds the
 * opening block may contain cursor motion, never printed indentation. */
export function encodeClearedHistory(rows: readonly string[]): string[] {
  const encoded = rows.map(encodeClearedRow);
  let ink: string | undefined;
  for (const [index, row] of rows.entries()) {
    const run = INDENTED_INK.exec(row);
    if (!run) break;
    if (ink === run[2]) {
      encoded[index - 1] = encoded[index - 1]!.slice(0, -RESET_INK.length);
      encoded[index] = cursorForward(run[1]!.length) + run[3] + RESET_INK;
    }
    ink = run[2];
  }
  return encoded;
}

/** Only after erase: leave unstyled gaps blank, never skip the final cell. */
export function encodeClearedRow(row: string): string {
  const adjacent =
    row.includes(`${RESET_INK}${ESC}[38;5;`) ||
    row.includes(`${ESC}[22m${ESC}[1m`) ||
    row.includes(`${ESC}[22m${ESC}[2m`);
  if (!adjacent && !row.includes("      ")) return row;
  const runs = closedRuns(row);
  if (!runs) return row;
  const encoded = skipPadding(runs);
  return adjacent ? mergeStyles(encoded) : encoded;
}

function skipPadding(runs: readonly string[]): string {
  return runs
    .map((run, index) => {
      if (run.startsWith(ESC)) return run;
      return run.replace(/ {6,}/g, (spaces, offset) => {
        if (index === runs.length - 1 && offset + spaces.length === run.length) return spaces;
        return cursorForward(spaces.length);
      });
    })
    .join("");
}
