import truncateAnsiString from "@/terminal-runtime/text/ansi-slice.js";
import { wrapAnsi } from "@/terminal-runtime/text/ansi-wrap.js";
import { paintCellWidth } from "@/terminal-runtime/text/cell-width.js";

/** Subset of wrap modes actually consumed by wrapText (no layout Styles). */
export type TextWrapType =
  | "wrap"
  | "wrap-trim"
  | "wrap-stream"
  | "end"
  | "middle"
  | "truncate-end"
  | "truncate"
  | "truncate-middle"
  | "truncate-start";

const ELLIPSIS = "…";

function sliceFit(text: string, start: number, end: number): string {
  const s = truncateAnsiString(text, start, end);
  return paintCellWidth(s) > end - start ? truncateAnsiString(text, start, end - 1) : s;
}

function truncate(text: string, columns: number, position: "start" | "middle" | "end"): string {
  if (columns < 1) return "";
  if (columns === 1) return ELLIPSIS;

  const length = paintCellWidth(text);
  if (length <= columns) return text;

  if (position === "start") {
    return ELLIPSIS + sliceFit(text, length - columns + 1, length);
  }
  if (position === "middle") {
    const half = Math.floor(columns / 2);
    return (
      sliceFit(text, 0, half) + ELLIPSIS + sliceFit(text, length - (columns - half) + 1, length)
    );
  }
  return sliceFit(text, 0, columns - 1) + ELLIPSIS;
}

const LEADING_ANSI_RE = /^(?:\u001b\[[0-9;]*m|\u001b\]8;;[^\u0007\u001b]*(?:\u0007|\u001b\\))*/;

export function elideWrapBoundarySpace(line: string): { line: string; elided: boolean } {
  const prefixLen = LEADING_ANSI_RE.exec(line)?.[0].length ?? 0;
  if (line[prefixLen] !== " ") return { line, elided: false };
  const rest = line.slice(prefixLen + 1);

  if (paintCellWidth(rest) === 0) return { line, elided: false };
  return { line: line.slice(0, prefixLen) + rest, elided: true };
}

/**
 * Rows of a wrapping text box: each line breaks on words, and a row the wrap opened
 * drops the one space it broke on unless that leaves it blank.
 */
export function wrapBoxRows(text: string, columns: number): string[] {
  const rows: string[] = [];
  for (const line of text.split("\n")) {
    const [first = "", ...continued] = wrapText(line, columns, "wrap").split("\n");
    rows.push(first);
    for (const row of continued) rows.push(elideWrapBoundarySpace(row).line);
  }
  return rows;
}

export default function wrapText(
  text: string,
  maxWidth: number,
  wrapType: TextWrapType | undefined,
): string {
  if (wrapType === "wrap" || wrapType === "wrap-stream") {
    return wrapAnsi(text, maxWidth, { trim: false, hard: true });
  }

  if (wrapType === "wrap-trim") {
    return wrapAnsi(text, maxWidth, {
      trim: true,
      hard: true,
    });
  }

  if (wrapType!.startsWith("truncate")) {
    let position: "end" | "middle" | "start" = "end";

    if (wrapType === "truncate-middle") {
      position = "middle";
    }

    if (wrapType === "truncate-start") {
      position = "start";
    }

    return truncate(text, maxWidth, position);
  }

  return text;
}
