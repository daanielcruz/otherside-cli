import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import type { TerminalColor } from "@/terminal-runtime/text/style-model.js";
import { labelColumnWidth } from "@/ui/chrome/string-view-panel.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/** Columns between the widest name of a list and the facts that follow it. */
const NAME_COLUMN_GAP = 3;
/** Columns between the widest label of a detail table and its values. */
const TABLE_COLUMN_GAP = 2;
const CURSOR = Glyph.chevron;
const NO_CURSOR = " ".repeat(stringWidth(Glyph.chevron));

/** A status glyph and the hue it reads in. */
export interface StatusMark {
  glyph: string;
  color: TerminalColor;
}

export interface NamedRow {
  name: string;
  /** Leads the name, so a column of rows reads by status first. */
  mark?: StatusMark | undefined;
  /** Short facts after the name column, joined by the divider and read muted. */
  facts: readonly string[];
  selected: boolean;
}

/**
 * Rows of names in one column with their facts aligned after the widest name. The
 * cursor and the name share the focus hue; a row's status glyph keeps its own.
 */
export function namedRowLines(rows: readonly NamedRow[], contentWidth: number): string[] {
  const column = labelColumnWidth(
    rows.map((row) => row.name),
    NAME_COLUMN_GAP,
  );
  return rows.map((row) => namedRowLine(row, column, contentWidth));
}

function namedRowLine(row: NamedRow, column: number, contentWidth: number): string {
  const cursor = row.selected
    ? renderTextWithStyles(CURSOR, { color: Color.panelAccent })
    : NO_CURSOR;
  const mark = row.mark
    ? `${renderTextWithStyles(row.mark.glyph, { color: row.mark.color })} `
    : "";
  const lead = stringWidth(NO_CURSOR) + (row.mark ? stringWidth(row.mark.glyph) + 1 : 0);
  const nameWidth = Math.max(1, contentWidth - lead);
  const name = truncateEllipsis(row.name, nameWidth);
  let line =
    cursor +
    mark +
    renderTextWithStyles(name, { color: row.selected ? Color.panelAccent : Color.text });
  const facts = row.facts.join(Glyph.divider);
  if (facts.length === 0) return line;
  const used = lead + stringWidth(name);
  const pad = Math.max(1, column - stringWidth(name));
  const room = contentWidth - used - pad;
  if (room <= 0) return line;
  line +=
    " ".repeat(pad) + renderTextWithStyles(truncateEllipsis(facts, room), { color: Color.muted });
  return line;
}

/** One `Label:` row of a detail table; the value is plain text in one hue, or pre-styled. */
export interface TableRow {
  label: string;
  value: string;
  /** Absent, the value is already styled and is placed as it is. */
  color?: TerminalColor | undefined;
}

/**
 * A two-column table: bold `Label:` cells padded to the widest label, values wrapping
 * under their own column so a long path never runs back under the labels.
 */
export function tableLines(rows: readonly TableRow[], contentWidth: number): string[] {
  const column = labelColumnWidth(
    rows.map((row) => `${row.label}:`),
    TABLE_COLUMN_GAP,
  );
  const valueWidth = Math.max(1, contentWidth - column);
  const hanging = " ".repeat(column);
  const lines: string[] = [];
  for (const row of rows) {
    const label = `${row.label}:`;
    const head =
      renderTextWithStyles(label, { bold: true }) + " ".repeat(column - stringWidth(label));
    valueLines(row, valueWidth).forEach((part, index) => {
      lines.push((index === 0 ? head : hanging) + part);
    });
  }
  return lines;
}

function valueLines(row: TableRow, width: number): string[] {
  const { color } = row;
  if (color === undefined) return [row.value];
  return wrapProse(row.value, width).map((part) => renderTextWithStyles(part, { color }));
}

/** A bold `Label: ` followed by its value on the same row, outside any table. */
export function inlineFactLine(label: string, value: string, color: TerminalColor): string {
  return (
    renderTextWithStyles(`${label}: `, { bold: true }) + renderTextWithStyles(value, { color })
  );
}

/**
 * A numbered action menu: the cursor and the focused label take the focus hue, the
 * numbers stay muted so the labels read first.
 */
export function numberedMenuLines(labels: readonly string[], focused: number): string[] {
  const numberWidth = `${labels.length}.`.length;
  return labels.map((label, index) => {
    const selected = index === focused;
    const cursor = selected
      ? renderTextWithStyles(CURSOR, { color: Color.panelAccent })
      : NO_CURSOR;
    const number = renderTextWithStyles(`${index + 1}.`.padEnd(numberWidth), {
      color: Color.muted,
    });
    const text = renderTextWithStyles(label, {
      color: selected ? Color.panelAccent : Color.text,
    });
    return `${cursor}${number} ${text}`;
  });
}
