import {
  type AnsiCode,
  ansiCodesToString,
  reduceAnsiCodes,
  reduceAnsiCodesIncremental,
  type Token,
  tokenize,
  undoAnsiCodes,
} from "@alcalzone/ansi-tokenize";
import { sharedGraphemeSegmenter } from "@/kernel/std/intl.ts";
import { paintCellWidth } from "@/terminal-runtime/text/cell-width.js";

function isTerminalCode(code: AnsiCode): boolean {
  return code.code === code.endCode;
}

function extractInitialCodes(codes: AnsiCode[]): AnsiCode[] {
  return codes.filter((c) => !isTerminalCode(c));
}

export default function truncateAnsiString(str: string, start: number, end?: number): string {
  const tokens = tokenize(str);
  let activeCodes: AnsiCode[] = [];
  let position = 0;
  let result = "";
  let include = false;

  for (const token of tokens) {
    const width = token.type === "char" ? paintCellWidth(token.value) : 0;

    if (end !== undefined && position >= end) {
      if (token.type === "ansi" || width > 0 || !include) break;
    }

    if (token.type === "ansi") {
      activeCodes.push(token);
      if (include) {
        result += token.code;
      }
    } else {
      if (!include && position >= start) {
        if (start > 0 && width === 0) continue;
        include = true;

        activeCodes = extractInitialCodes(reduceAnsiCodes(activeCodes));
        result = ansiCodesToString(activeCodes);
      }

      if (include && token.type === "char") {
        result += token.value;
      }

      position += width;
    }
  }

  const activeStartCodes = extractInitialCodes(reduceAnsiCodes(activeCodes));
  result += ansiCodesToString(undoAnsiCodes(activeStartCodes));
  return result;
}

/**
 * `text` cut every `columns` cells in one pass over it. Each row is exactly what
 * `truncateAnsiString` returns for that row's range: it reopens the styles and link
 * it continues and closes them at its end.
 */
export function cellRows(text: string, columns: number): string[] {
  const width = paintCellWidth(text);
  if (width <= columns) return [text];
  const tokens: readonly RowToken[] = printableRuns(text) ?? tokenize(text);
  const rows: string[] = [];
  let seen: AnsiCode[] = [];
  let index = 0;
  let offset = 0;
  let position = 0;
  for (let start = 0; start < width; start += columns) {
    const end = start + columns;
    let active: AnsiCode[] | null = null;
    let row = "";
    for (; index < tokens.length; index++) {
      const token = tokens[index];
      if (token === undefined) break;
      if (token.type === "run") {
        if (position >= end) break;
        if (active === null) {
          active = extractInitialCodes(seen);
          row = ansiCodesToString(active);
        }
        let from = offset;
        const taken = Math.min(token.value.length - from, end - position);
        row += token.value.slice(from, from + taken);
        from += taken;
        position += taken;
        if (from < token.value.length) {
          offset = from;
          break;
        }
        offset = 0;
        continue;
      }
      const cells = token.type === "char" ? paintCellWidth(token.value) : 0;
      if (position >= end && (token.type === "ansi" || cells > 0 || active === null)) break;
      if (token.type === "ansi") {
        seen = reduceAnsiCodesIncremental(seen, [token]);
        if (active !== null) {
          active.push(token);
          row += token.code;
        }
        continue;
      }
      if (active === null && position >= start) {
        if (start > 0 && cells === 0) continue;
        active = extractInitialCodes(seen);
        row = ansiCodesToString(active);
      }
      if (active !== null && token.type === "char") row += token.value;
      position += cells;
    }
    const open = extractInitialCodes(reduceAnsiCodes(active ?? seen));
    rows.push(row + ansiCodesToString(undoAnsiCodes(open)));
  }
  return rows;
}

/** Printable ASCII between escape sequences: each character is one cell and one grapheme. */
interface CellRun {
  readonly type: "run";
  readonly value: string;
}

type RowToken = Token | CellRun;

const ESC_CODE = 0x1b;
const BEL_CODE = 0x07;
const C1_ST_CODE = 0x9c;
const LINK_PREFIX = "\u001b]8;";

/**
 * `text` as the tokens `tokenize` makes of it, with each stretch of printable ASCII
 * kept as one run, or null when it holds a control character or a sequence other than
 * a style or a link. Only the stretches around other characters are split into
 * graphemes, each bounded where the whole text's grapheme breaks fall anyway.
 */
function printableRuns(text: string): RowToken[] | null {
  const tokens: RowToken[] = [];
  let runStart = 0;
  let index = 0;
  const flushRun = (end: number): void => {
    if (end > runStart) tokens.push({ type: "run", value: text.slice(runStart, end) });
  };
  while (index < text.length) {
    const code = text.charCodeAt(index);
    if (isPrintableAscii(code)) {
      index++;
      continue;
    }
    if (code === ESC_CODE) {
      const sequenceEnd = styleOrLinkEnd(text, index);
      if (sequenceEnd === -1) return null;
      const codes = tokenize(text.slice(index, sequenceEnd));
      if (!codes.every((token) => token.type === "ansi")) return null;
      flushRun(index);
      tokens.push(...codes);
      index = runStart = sequenceEnd;
      continue;
    }
    if (isControl(code)) return null;
    // A mark can join the character before it, so the stretch starts one back. Right
    // after a sequence it would join the sequence's last byte, which `tokenize` skips.
    const stretchStart = index > runStart ? index - 1 : index;
    if (stretchStart === index && index > 0 && joinsPrevious(text, index)) return null;
    const stretchEnd = graphemeStretchEnd(text, index + 1);
    if (stretchEnd === -1) return null;
    flushRun(stretchStart);
    for (const { segment } of sharedGraphemeSegmenter().segment(
      text.slice(stretchStart, stretchEnd),
    )) {
      tokens.push({ type: "char", value: segment, fullWidth: false });
    }
    index = runStart = stretchEnd;
  }
  flushRun(index);
  return tokens;
}

function joinsPrevious(text: string, index: number): boolean {
  const units = (text.codePointAt(index) ?? 0) > 0xffff ? 2 : 1;
  const [first] = sharedGraphemeSegmenter().segment(text.slice(index - 1, index + units));
  return first !== undefined && first.segment.length > 1;
}

function isPrintableAscii(code: number): boolean {
  return code >= 0x20 && code <= 0x7e;
}

function isControl(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code < 0xa0);
}

/**
 * The first index from `from` where a grapheme break is certain: before an escape,
 * at the end, or after a printable ASCII character that another printable one or an
 * escape follows. -1 when a control character comes first.
 */
function graphemeStretchEnd(text: string, from: number): number {
  for (let index = from; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === ESC_CODE) return index;
    if (isControl(code)) return -1;
    if (!isPrintableAscii(code)) continue;
    const next = text.charCodeAt(index + 1);
    if (index + 1 === text.length || next === ESC_CODE || isPrintableAscii(next)) {
      return index + 1;
    }
  }
  return text.length;
}

/** End of the SGR or OSC 8 sequence starting at `index`, or -1 for any other sequence. */
function styleOrLinkEnd(text: string, index: number): number {
  const introducer = text[index + 1];
  if (introducer === "[") {
    for (let cursor = index + 2; cursor < text.length; cursor++) {
      const code = text.charCodeAt(cursor);
      if (code === 0x6d) return cursor + 1;
      if (code !== 0x3b && (code < 0x30 || code > 0x39)) return -1;
    }
    return -1;
  }
  if (introducer !== "]" || !text.startsWith(LINK_PREFIX, index)) return -1;
  const paramsEnd = text.indexOf(";", index + LINK_PREFIX.length);
  if (paramsEnd === -1) return -1;
  for (let cursor = paramsEnd + 1; cursor < text.length; cursor++) {
    const code = text.charCodeAt(cursor);
    if (code === BEL_CODE || code === C1_ST_CODE) return cursor + 1;
    if (code === ESC_CODE && text[cursor + 1] === "\\") return cursor + 2;
  }
  return -1;
}
