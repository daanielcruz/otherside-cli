import { isMcpToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import { sharedGraphemeSegmenter } from "@/kernel/std/intl.ts";
import truncateAnsiString from "@/terminal-runtime/text/ansi-slice.js";
import { paintCellWidth, stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import wrapText, { wrapBoxRows } from "@/terminal-runtime/text/line-fold.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import type { TerminalTextStyle } from "@/terminal-runtime/text/style-model.js";
import { bashHeaderCommand } from "@/ui/transcript/tool-render/args.ts";
import { expandTabsPreservingAnsi, normalizeNewlines } from "@/ui/transcript/tool-render/format.ts";

/** A tool's title: the name, its argument between brackets, and what follows them. */
export interface ToolTitle {
  /** Painted at the start of the first row, already styled. */
  head: string;
  /** Cells `head` covers; continuation rows indent by it, so the argument reads as one field. */
  headWidth: number;
  /** The text between the brackets. Empty draws no brackets. */
  argument: string;
  /** Style of the brackets and the argument between them. */
  argumentStyle: TerminalTextStyle;
  /** Painted after the closing bracket, already styled. */
  suffix?: string;
}

/** How much of a title's argument a presentation shows. An absent bound is no bound. */
export interface TitleLimit {
  /** The argument's first lines. */
  readonly lines?: number;
  /**
   * Characters kept of those lines, counted as a string counts them (UTF-16 units). The
   * cut never splits a character.
   */
  readonly characters?: number;
  /** Physical rows the whole title may take; past them the argument gives up cells. */
  readonly rows?: number;
}

/** Shows the argument whole. */
export const WHOLE_TITLE: TitleLimit = {};

/** A shell command reads at a glance in its first two lines. */
const COMPACT_COMMAND: TitleLimit = { lines: 2, characters: 160 };

/**
 * A server names its own arguments and can hand over a whole script, so nothing earlier
 * bounds them: its title takes one row.
 */
const COMPACT_SERVER_CALL: TitleLimit = { rows: 1 };

/**
 * How a compact presentation bounds a tool's title. Every other title is bounded where its
 * argument is summarized — a Bash call that edits a file in place names that file, a path
 * shortened like any other.
 */
export function compactTitleLimit(toolName: string, args: unknown): TitleLimit {
  if (toolName === "Bash" && bashHeaderCommand(args) !== null) return COMPACT_COMMAND;
  if (isMcpToolName(toolName)) return COMPACT_SERVER_CALL;
  return WHOLE_TITLE;
}

const BRACKETS_WIDTH = stringWidth("()");
const ELLIPSIS = "…";

/**
 * Lays a title out within `width` columns. Continuations line up under the argument's
 * opening bracket. The brackets wrap together with the argument rather than being added
 * to finished rows: a row measured for the argument alone and then given a bracket is one
 * column past the terminal, which folds that column onto a row of its own.
 *
 * Whatever `limit` cuts is cut from the argument and marked with an ellipsis, so every
 * title ends on its closing bracket and its suffix. Past `limit.rows` the argument gives
 * up painted cells; a title held to some rows also keeps no more lines than that. The
 * argument is split into rows at its own line breaks and has every other control
 * flattened: one rendered row must stay one physical row.
 */
export function toolTitleRows(title: ToolTitle, width: number, limit: TitleLimit): string[] {
  const { head, headWidth, argumentStyle, suffix = "" } = title;
  const argument = rowSafeText(clipArgument(normalizeNewlines(title.argument), limit));
  if (argument.length === 0 && suffix.length === 0) return [head];
  const budget = Math.max(1, width - headWidth);
  const continuation = " ".repeat(headWidth);
  const layout = (shown: string): string[] => {
    const brackets = shown.length > 0 ? renderTextWithStyles(`(${shown})`, argumentStyle) : "";
    return wrapBoxRows(brackets + suffix, budget).map((row, index) =>
      index === 0 ? head + row : continuation + row,
    );
  };
  const whole = layout(argument);
  const { rows } = limit;
  if (rows === undefined || whole.length <= rows || argument.length === 0) return whole;
  // A wide glyph that cannot finish a row starts the next one and leaves a cell unused,
  // so the first cut can still spill onto one more row; each retry gives up one more cell.
  const capacity = rows * budget - BRACKETS_WIDTH - stringWidth(suffix);
  for (let room = capacity; room >= 1; room--) {
    const fitted = layout(wrapText(argument, room, "truncate-end"));
    if (fitted.length <= rows) return fitted;
  }
  // Too narrow for even an ellipsis between the brackets: the painter's clip takes over.
  return whole.slice(0, rows);
}

/** The argument's first lines and characters, trimmed and marked when anything was cut. */
function clipArgument(text: string, limit: TitleLimit): string {
  const lineCount = Math.min(limit.lines ?? Infinity, limit.rows ?? Infinity);
  const lines = text.split("\n");
  let kept = lines.length > lineCount ? lines.slice(0, lineCount).join("\n") : text;
  if (limit.characters !== undefined) kept = leadingCharacters(kept, limit.characters);
  return kept === text ? text : `${kept.trim()}${ELLIPSIS}`;
}

/**
 * The text's first `count` visible characters. Escape sequences are not characters: a
 * styled or linked argument is cut where its visible part ends, its styles and links
 * closed there.
 */
function leadingCharacters(text: string, count: number): string {
  const visible = stripAnsi(text);
  if (visible.length <= count) return text;
  let kept = "";
  for (const { segment } of sharedGraphemeSegmenter().segment(visible)) {
    if (kept.length + segment.length > count) break;
    kept += segment;
  }
  return visible === text ? kept : truncateAnsiString(text, 0, paintCellWidth(kept));
}

function rowSafeText(text: string): string {
  return text.split("\n").map(expandTabsPreservingAnsi).join("\n");
}
