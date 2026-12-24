import { sharedGraphemeSegmenter } from "@/kernel/std/intl.ts";
import { BEL, ESC } from "@/terminal-runtime/terminal/ansi-control.js";
import { osc8UrlLink } from "@/terminal-runtime/terminal/hyperlink-sequences.js";
import { terminalAllowsLinks } from "@/terminal-runtime/terminal/link-policy.js";
import { openBoundaryScanner } from "@/terminal-runtime/terminal/stream-boundaries.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";

type WrapAnsiOptions = {
  hard?: boolean;
  wordWrap?: boolean;
  trim?: boolean;
};

// The native wrapper reads a link only when a bell ends it: a link ended by ST
// counts its label as no width and never breaks it. Links travel through the wrap
// bell-ended and come back the way the caller wrote them.
const ST_LINK = new RegExp(`${ESC}\\]8;([^;${BEL}${ESC}]*);([^${BEL}${ESC}]*)${ESC}\\\\`, "g");
const BELL_LINK = new RegExp(`${ESC}\\]8;([^;${BEL}${ESC}]*);([^${BEL}${ESC}]*)${BEL}`, "g");

// A cluster of several code points that the native wrapper would measure one code
// point at a time stands in as a single private-use character of the cluster's width.
const NARROW_STAND_IN = "\u{F0000}";
const WIDE_STAND_IN = "\u{2FA1D}";
const STAND_INS = /[\u{F0000}\u{2FA1D}]/gu;
const NON_ASCII = /[^\x00-\x7f]/;

const EXTENDED_COLOR = new RegExp(`${ESC}\\[[34]8;[25];`);
const SGR = new RegExp(`${ESC}\\[([\\d;]*)m`, "g");
const BASIC_FOREGROUND = /^(3[0-79]|9[0-7])$/;
const BASIC_BACKGROUND = /^(4[0-79]|10[0-7])$/;

/**
 * Wrap styled text to a column. A row break never changes the layout of the text
 * around it: links, styles and wide clusters wrap the same whether or not the
 * terminal shows links, and every row carries the link and colours it continues.
 */
function wrapAnsi(input: string, columns: number, options?: WrapAnsiOptions): string {
  if (!(columns > 0)) return input;
  const source = input.replace(ST_LINK, `${ESC}]8;$1;$2${BEL}`);
  const stLinks = source !== input;
  let wrapped = wrapClusters(source, columns, options);
  if (EXTENDED_COLOR.test(source) && wrapped.includes("\n")) wrapped = carryExtendedColors(wrapped);
  return stLinks ? wrapped.replace(BELL_LINK, `${ESC}]8;$1;$2${ESC}\\`) : wrapped;
}

function wrapClusters(input: string, columns: number, options?: WrapAnsiOptions): string {
  if (!NON_ASCII.test(input)) return Bun.wrapAnsi(input, columns, options);
  const clusters: string[] = [];
  let standIn = "";
  let substituted = false;
  for (const fragment of terminalFragments(input)) {
    if (fragment.type === "sequence") {
      standIn += fragment.value;
      continue;
    }
    for (const { segment } of sharedGraphemeSegmenter().segment(fragment.value)) {
      const firstLength = (segment.codePointAt(0) ?? 0) > 0xffff ? 2 : 1;
      const width = segment.length > firstLength ? stringWidth(segment) : 0;
      if (width === 1 || width === 2) {
        clusters.push(segment);
        standIn += width === 1 ? NARROW_STAND_IN : WIDE_STAND_IN;
        substituted = true;
        continue;
      }
      for (const literal of segment.match(STAND_INS) ?? []) clusters.push(literal);
      standIn += segment;
    }
  }
  if (!substituted) return Bun.wrapAnsi(input, columns, options);
  let next = 0;
  let output = "";
  for (const fragment of terminalFragments(Bun.wrapAnsi(standIn, columns, options))) {
    output +=
      fragment.type === "sequence"
        ? fragment.value
        : fragment.value.replace(STAND_INS, (literal) => clusters[next++] ?? literal);
  }
  return output;
}

function terminalFragments(text: string) {
  const scanner = openBoundaryScanner();
  return [...scanner.accept(text), ...scanner.drain()];
}

/** The native wrapper reopens basic colours on the next row but not 256-colour or RGB ones. */
function carryExtendedColors(text: string): string {
  let output = "";
  let foreground = "";
  let background = "";
  let start = 0;
  SGR.lastIndex = 0;
  for (let match = SGR.exec(text); match !== null; match = SGR.exec(text)) {
    output += carryRowColors(text.slice(start, match.index), foreground, background);
    output += match[0];
    start = SGR.lastIndex;
    const params = match[1] ?? "";
    if (params === "" || params === "0") foreground = background = "";
    else if (params.startsWith("38;")) foreground = match[0];
    else if (BASIC_FOREGROUND.test(params)) foreground = "";
    else if (params.startsWith("48;")) background = match[0];
    else if (BASIC_BACKGROUND.test(params)) background = "";
  }
  return output + carryRowColors(text.slice(start), foreground, background);
}

function carryRowColors(text: string, foreground: string, background: string): string {
  if (text === "" || (foreground === "" && background === "")) return text;
  const close = `${foreground ? `${ESC}[39m` : ""}${background ? `${ESC}[49m` : ""}`;
  return text.replaceAll("\n", `${close}\n${foreground}${background}`);
}

/** Leading colour sequences, then the space the wrap broke on. */
const BREAK_INDENT_RE = new RegExp(`^((?:${ESC}\\[[0-9;]*m)*) +`);

/**
 * Wrap prose to a column, breaking between words and only inside a word too long to fit.
 *
 * The first row keeps whatever indentation the caller built into the text — a list
 * marker or a quote sits there and is part of the content. Every row after it is the
 * wrapper's own, so the space it chose to break on is dropped: kept, it lands at the
 * start of the row whenever the previous row filled the column exactly, and pushes that
 * one row a column further in than its neighbours.
 */
export function wrapProse(
  text: string,
  columns: number,
  options: Pick<WrapAnsiOptions, "hard"> = {},
): string[] {
  const [first = "", ...rest] = wrapAnsi(text, columns, {
    hard: options.hard ?? true,
    trim: false,
    wordWrap: true,
  }).split("\n");
  return [first, ...rest.map((row) => row.replace(BREAK_INDENT_RE, "$1"))];
}

export function wrapUrlLink(url: string, columns: number): string[] {
  const text = terminalAllowsLinks() ? osc8UrlLink({ url, label: url }) : url;
  return wrapAnsi(text, columns, { hard: true, trim: false, wordWrap: true }).split("\n");
}

export { wrapAnsi };
