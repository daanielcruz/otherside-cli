import truncateAnsiString from "@/terminal-runtime/text/ansi-slice.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";

const HORIZONTAL_PADDING = 2;
/** Minimum columns kept between the left status and the right-aligned segment. */
const MIN_GAP = 2;
/** Share of the row a right-aligned segment may claim before the left status suffers. */
const RIGHT_LANE_SHARE = 0.45;

/** Columns a status row will spend on its right-aligned segment. */
export function rightLaneBudget(width: number): number {
  const columns = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  return Math.max(0, Math.min(Math.floor(columns * RIGHT_LANE_SHARE), columns - 4));
}

function rowPadding(width: number): { pad: number; inner: number } {
  const columns = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 1;
  const pad = Math.min(HORIZONTAL_PADDING, columns);
  return { pad, inner: Math.max(0, columns - pad * 2) };
}

/** Whether `right` keeps its place on a row of `inner` columns; it must fit with a gap. */
function rightFits(right: string | undefined, inner: number): right is string {
  if (right === undefined) return false;
  const rightWidth = stringWidth(right);
  return rightWidth > 0 && rightWidth + MIN_GAP <= inner;
}

/** Columns the left content gets on a row of `width` that also carries `right`. */
function leftLaneBudget(width: number, right?: string): number {
  const { inner } = rowPadding(width);
  return rightFits(right, inner) ? inner - stringWidth(right) - MIN_GAP : inner;
}

/**
 * Assemble one status row: left content, filler spaces, optional right-aligned
 * segment. When the row is too narrow, the right segment is dropped entirely
 * rather than overflowing; the left side then uses the full inner width.
 */
export function formatStatusRow(left: string, width: number, right?: string): string {
  const { pad, inner } = rowPadding(width);
  const leftPadding = " ".repeat(pad);
  const leftBudget = leftLaneBudget(width, right);
  if (!rightFits(right, inner)) return leftPadding + truncateAnsiString(left, 0, leftBudget);

  const rightWidth = stringWidth(right);
  const leftClipped = truncateAnsiString(left, 0, leftBudget);
  const leftWidth = stringWidth(leftClipped);
  const filler = Math.max(MIN_GAP, inner - leftWidth - rightWidth);
  return leftPadding + leftClipped + " ".repeat(filler) + right;
}
