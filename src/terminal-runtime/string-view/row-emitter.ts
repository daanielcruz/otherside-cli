import type { CaretPosition } from "@/terminal-runtime/string-view/component.js";
import {
  encodeClearedHistory,
  encodeClearedRow,
  encodeLiveDividers,
  rewriteRow,
} from "@/terminal-runtime/string-view/row-encoding.js";
import {
  BEGIN_SYNCHRONIZED_OUTPUT,
  CURSOR_HOME,
  cursorDown,
  cursorForward,
  cursorPosition,
  cursorUp,
  END_SYNCHRONIZED_OUTPUT,
  ERASE_DISPLAY_TO_END,
  ERASE_LINE,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
  NEXT_LINE,
} from "@/terminal-runtime/terminal/control-sequences.js";
import { AUTO_WRAP_OFF, AUTO_WRAP_ON } from "@/terminal-runtime/terminal/private-modes.js";
import { cellClip } from "@/terminal-runtime/text/cell-clip.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";

const SURFACE_RESET = ERASE_SCREEN + CURSOR_HOME + ERASE_SCROLLBACK;

export type InlinePaintGeometry = {
  width: number;
  height: number;
  reseed?: boolean;
  transient?: boolean;
  repeatDividers?: boolean;
  /**
   * Where the insertion point sits, in rows of the frame. The real cursor is left
   * there at the end of every paint: it stays hidden, but the terminal draws a pending
   * dead-key composition at it, so leaving it wherever the diff happened to end puts
   * the accent on an unrelated row.
   */
  caret?: CaretPosition | null;
};

export type InlinePaint = {
  bytes: string;
};

export type InlinePainterHooks = {
  onCompareRow?: (row: number) => void;
};

type PaintMemory = {
  lines: readonly string[];
  width: number;
  height: number;
  historyDepth: number;
  penRow: number;
};

type PaintPacket = {
  bytes: string;
  historyDepth: number;
  penRow: number;
  /** True while the bytes still owe their synchronized-output terminator. */
  atomicPending: boolean;
};

export class InlineRowPainter {
  private memory: PaintMemory | undefined;
  private reseedNextPaint = false;
  private surfaceOpen = false;
  private narrowedSinceSnapshot = false;
  // Only a viewport of settled rows can still be reached. A temporary footer
  // hides the start of this window; exposed includes any physical gap on screen.
  private reachable: readonly string[] = [];
  private exposed: readonly string[] = [];
  private ordinaryHeight = 0;
  // A short reset leaves free rows between its history and the live frame.
  private gapBelowHistory = false;

  constructor(private readonly hooks: InlinePainterHooks = {}) {}

  invalidateTerminalMemory(): void {
    this.memory = undefined;
    this.reachable = [];
    this.exposed = [];
    this.gapBelowHistory = false;
    this.reseedNextPaint = true;
  }

  abortSurface(interruptedFrame = ""): string {
    this.surfaceOpen = false;
    this.invalidateTerminalMemory();
    // A partial write can stop between the two mode changes in the live frame.
    const restoreWrap = interruptedFrame.includes(AUTO_WRAP_OFF) ? AUTO_WRAP_ON : "";
    return restoreWrap + END_SYNCHRONIZED_OUTPUT;
  }

  /** Absolute 1-based screen row the last paint parked the cursor on; null before any paint. */
  parkedScreenRow(): number | null {
    if (this.memory === undefined) return null;
    const screenRows = Math.max(1, this.memory.height);
    const screenRow = Math.min(screenRows - 1, this.memory.penRow - this.memory.historyDepth);
    return Math.max(0, screenRow) + 1;
  }

  /** Steps from the caret to a fresh row under the frame, so what is written next leaves it whole. */
  stepBelowFrame(): string {
    if (this.memory === undefined) return NEXT_LINE;
    const rowsBelow = this.memory.lines.length - 1 - this.memory.penRow;
    return (rowsBelow > 0 ? cursorDown(rowsBelow) : "") + NEXT_LINE;
  }

  emit(nextLines: readonly string[], options: InlinePaintGeometry): InlinePaint {
    return this.emitRows(nextLines, options, 0);
  }

  emitFrame(frameLines: readonly string[], options: InlinePaintGeometry): InlinePaint {
    return this.commitScrollback([], frameLines, options);
  }

  private needsWindow(options: InlinePaintGeometry): boolean {
    return (
      !!options.transient || this.gapBelowHistory || this.exposed.length !== this.reachable.length
    );
  }

  /** Repaint from the native boundary, or decline if it may have scrolled out of reach. */
  resizeFrame(
    frame: readonly string[],
    options: InlinePaintGeometry,
    dividerCell?: string,
  ): InlinePaint | undefined {
    const previous = this.memory;
    const { width, height, caret } = options;
    if (!previous || options.reseed || !caret || this.narrowedSinceSnapshot) return;
    if (this.needsWindow(options)) return;
    if (frame.length !== previous.lines.length || frame.length >= height) return;
    if (caret.row !== previous.penRow || !canReachLiveStart(previous, options, dividerCell)) return;

    const lines = fitRowsToWidth(frame, width);
    // At unchanged width the pen still identifies the first live row exactly.
    // Explicit line feeds restore any rows lost below it, scrolling only as needed.
    // Narrowing can split the divider, so reserve the frame from the bottom instead.
    const lastRow = lines.length - 1;
    const clearLive = cursorUp(previous.penRow) + "\r" + ERASE_DISPLAY_TO_END;
    const narrowed = width < previous.width;
    const anchor = narrowed
      ? "\r\n".repeat(lastRow) + cursorDown(height - 1) + cursorUp(lastRow)
      : "";
    const bytes = BEGIN_SYNCHRONIZED_OUTPUT + clearLive + anchor + serializeRows(lines, 0);
    this.narrowedSinceSnapshot = narrowed;
    // Reflow can split any row of the native prefix. Only new commits are known then.
    this.reachable = narrowed ? [] : this.reachable.slice(lines.length - height);
    this.exposed = this.reachable;
    return { bytes: this.finishAnchoredFrame(bytes, lines, options) };
  }

  /** Once history fills the viewport, its last row anchors any later live frame. */
  beginSurface(
    history: readonly string[],
    width: number,
    height: number,
    chunkThreshold = Number.POSITIVE_INFINITY,
  ): { bytes: string; chunked: boolean } {
    this.invalidateTerminalMemory();
    const lines = fitRowsToWidth(history, width);
    this.reachable = lines.slice(Math.max(0, lines.length - height));
    const reset = this.surfaceReset();
    // CRLF and NEL both cost two bytes. Count only up to the limit, then join
    // once. During a long replay a resize between CR and LF can lose a row.
    let size = Buffer.byteLength(reset) + Math.max(0, lines.length - 1) * NEXT_LINE.length;
    for (const line of lines) {
      if (size >= chunkThreshold) break;
      size += Buffer.byteLength(line);
    }
    const chunked = size >= chunkThreshold;
    const bytes = reset + lines.join(chunked ? NEXT_LINE : "\r\n");
    this.surfaceOpen = true;
    return { bytes, chunked };
  }

  // A replacement reset stays inside the same update until a complete frame owns the caret.
  private surfaceReset(): string {
    return this.surfaceOpen ? SURFACE_RESET : BEGIN_SYNCHRONIZED_OUTPUT + SURFACE_RESET;
  }

  finishSurface(
    frame: readonly string[],
    options: InlinePaintGeometry,
    appended: readonly string[] = [],
  ): string {
    const lines = fitRowsToWidth(frame, options.width);
    const additions = fitRowsToWidth(appended, options.width);
    this.layoutHistory([...this.reachable, ...additions], lines.length, options);
    const covered = this.reachable.length - this.exposed.length;
    const live = serializeRows(lines, options.caret ? 0 : undefined);
    let bytes = additions.length ? "\r\n" + serializeRows(additions) : "";
    if (covered > 0) {
      // Start at the oldest reachable row the footer hides: the rows it keeps move
      // up to sit directly above it. The live frame's line feeds scroll only the
      // retained overflow, exactly once.
      const lifted = this.exposed.length ? serializeRows(this.exposed) + "\r\n" : "";
      bytes += cursorUp(covered + this.exposed.length - 1) + "\r" + ERASE_DISPLAY_TO_END;
      bytes += lifted + live;
    } else if (lines.length) {
      bytes += "\r\n" + live;
    }
    this.reseedNextPaint = false;
    this.narrowedSinceSnapshot = false;
    return this.finishAnchoredFrame(bytes, lines, options);
  }

  private finishAnchoredFrame(
    bytes: string,
    lines: readonly string[],
    { width, height, caret }: InlinePaintGeometry,
  ): string {
    const packet = placeCaret(
      {
        bytes,
        historyDepth: lines.length - height,
        penRow: lines.length - 1,
        atomicPending: true,
      },
      offsetCaret(caret, 0),
      height,
    );
    this.recordPaint(lines, width, height, packet.historyDepth, packet.penRow);
    return packet.bytes + END_SYNCHRONIZED_OUTPUT;
  }

  commitScrollback(
    historyRows: readonly string[],
    liveRows: readonly string[],
    options: InlinePaintGeometry,
  ): InlinePaint {
    if (this.needsWindow(options)) {
      return this.paintWindow([...this.reachable, ...historyRows], liveRows, options);
    }
    const result = this.emitRows(
      historyRows.length ? [...historyRows, ...liveRows] : liveRows,
      options,
      historyRows.length,
    );
    if (historyRows.length) this.rebaseToLiveRows(options, historyRows.length);
    this.ordinaryHeight = liveRows.length;
    const capacity = Math.max(0, -(this.memory?.historyDepth ?? 0));
    if (historyRows.length || this.reachable.length > capacity) {
      const rows = [...this.reachable, ...historyRows.slice(-options.height)];
      this.reachable = rows.slice(Math.max(0, rows.length - capacity));
      this.exposed = this.reachable;
    }
    return result;
  }

  private paintWindow(
    history: readonly string[],
    liveRows: readonly string[],
    options: InlinePaintGeometry,
  ): InlinePaint {
    // Undo the rebase only for known cells. The normal diff then restores the
    // rows that a panel covered, without addressing any native scrollback.
    const previous = this.memory;
    if (previous && this.exposed.length) {
      const count = this.exposed.length;
      this.memory = {
        ...previous,
        lines: [...fitRowsToWidth(this.exposed, previous.width), ...previous.lines],
        historyDepth: previous.historyDepth + count,
        penRow: previous.penRow + count,
      };
    }
    const unknown = Math.max(0, -(this.memory?.historyDepth ?? 0));
    const shown = this.layoutHistory(history, liveRows.length, {
      ...options,
      height: options.height - unknown,
    });
    const result = this.emitRows([...shown, ...liveRows], options, shown.length);
    this.rebaseToLiveRows(options, shown.length);
    return result;
  }

  private layoutHistory(
    history: readonly string[],
    frameHeight: number,
    { height, transient }: InlinePaintGeometry,
  ): readonly string[] {
    if (!transient) this.ordinaryHeight = frameHeight;
    const capacity = Math.max(0, height - this.ordinaryHeight);
    const overflow = Math.max(0, history.length - capacity);
    const room = Math.max(0, height - frameHeight);
    this.reachable = history.slice(overflow);
    // A taller temporary footer hides the oldest reachable rows, so the newest
    // stay directly above it; they move back down when the footer shrinks.
    this.exposed = this.reachable.slice(Math.max(0, this.reachable.length - room));
    if (this.gapBelowHistory && this.reachable.length < capacity) {
      const free = Array<string>(room - this.exposed.length).fill("");
      this.exposed = [...this.exposed, ...free];
      return this.exposed;
    }
    this.gapBelowHistory = false;
    return overflow ? [...history.slice(0, overflow), ...this.exposed] : this.exposed;
  }

  /**
   * Re-lay-out the whole document. By default this is an ordinary paint: the rows are
   * diffed against what is on screen, so a document whose tail grew costs its tail.
   * `regenerate` asks for the destructive reset instead, which erases the scrollback
   * the reader is holding — authorized only when the screen is being taken over by a
   * different document, or when a resize has already invalidated what the terminal shows.
   */
  paintScrollback(
    historyRows: readonly string[],
    liveRows: readonly string[],
    options: InlinePaintGeometry,
    establishSurface = false,
  ): InlinePaint {
    this.narrowedSinceSnapshot = false;
    this.gapBelowHistory = false;
    const terminalHasRows = this.memory !== undefined;
    const shown = this.layoutHistory(historyRows, liveRows.length, options);
    const result = this.emitRows(
      [...shown, ...liveRows],
      { ...options, reseed: establishSurface && terminalHasRows },
      shown.length,
    );
    this.rebaseToLiveRows(options, shown.length);
    const gap = -(this.memory?.historyDepth ?? 0) - this.exposed.length;
    if (gap > 0) {
      this.gapBelowHistory = true;
      this.exposed = [...this.exposed, ...Array<string>(gap).fill("")];
    }
    return result;
  }

  /** `liveRowOffset` places the caller's frame-relative caret among `nextLines`. */
  private emitRows(
    requestedLines: readonly string[],
    options: InlinePaintGeometry,
    liveRowOffset: number,
  ): InlinePaint {
    const width = Math.max(1, options.width);
    const height = Math.max(0, options.height);
    const previous = this.memory;
    const nextLines = fitRowsToWidth(requestedLines, width);
    const reseed = options.reseed === true || this.reseedNextPaint;
    this.reseedNextPaint = false;

    const caret = offsetCaret(options.caret, liveRowOffset);
    const protectedStart = caret ? liveRowOffset : undefined;
    const completePaint = (packet: PaintPacket): InlinePaint => {
      const withCaret = placeCaret(packet, caret, height);
      this.recordPaint(nextLines, width, height, withCaret.historyDepth, withCaret.penRow);
      return { bytes: withCaret.bytes + (withCaret.atomicPending ? END_SYNCHRONIZED_OUTPUT : "") };
    };

    if (previous === undefined && !reseed) {
      return completePaint({
        bytes: serializeRows(nextLines, protectedStart),
        historyDepth: hiddenRowCount(nextLines.length, height),
        penRow: Math.max(0, nextLines.length - 1),
        atomicPending: false,
      });
    }

    if (
      reseed ||
      previous === undefined ||
      previous.width !== width ||
      previous.height !== height
    ) {
      return completePaint(
        reseedSurface(nextLines, liveRowOffset, this.surfaceReset(), {
          ...options,
          width,
          height,
          caret,
        }),
      );
    }

    // Identical rows leave the cursor where the last paint parked it, which is already
    // the caret: nothing on screen moved, so re-parking would emit bytes for no reason.
    if (rowsUnchanged(previous.lines, nextLines, this.hooks.onCompareRow)) {
      this.recordPaint(nextLines, width, height, previous.historyDepth, previous.penRow);
      return { bytes: "" };
    }

    if (extendsRows(previous.lines, nextLines, this.hooks.onCompareRow)) {
      return completePaint(
        appendRows({
          protectedStart,
          appendedLines: nextLines.slice(previous.lines.length),
          priorRowCount: previous.lines.length,
          penRow: previous.penRow,
          historyDepth: previous.historyDepth,
          height,
        }),
      );
    }

    const changedSpan = changedSpanBounds(previous.lines, nextLines, this.hooks.onCompareRow);
    if (changedSpan.start === -1) {
      this.recordPaint(nextLines, width, height, previous.historyDepth, previous.penRow);
      return { bytes: "" };
    }

    const historyPolicy = chooseHistoryEditPolicy(
      previous.historyDepth,
      nextLines.length,
      height,
      changedSpan,
    );
    if (historyPolicy === "recover-visible") {
      return completePaint(
        recoverReachableRows({
          protectedStart,
          nextLines,
          priorRowCount: previous.lines.length,
          penRow: previous.penRow,
          historyDepth: previous.historyDepth,
          height,
        }),
      );
    }
    if (historyPolicy === "leave-in-history") {
      this.recordPaint(nextLines, width, height, previous.historyDepth, previous.penRow);
      return { bytes: "" };
    }

    return completePaint(
      rewriteDamage({
        protectedStart,
        previousLines: previous.lines,
        nextLines,
        penRow: previous.penRow,
        // The repaint starts at the first row the cursor can still reach.
        changedSpanStart: Math.max(changedSpan.start, previous.historyDepth),
        changedSpanEnd: changedSpan.end,
        historyDepth: previous.historyDepth,
        height,
      }),
    );
  }

  // Rebases the tracked positions onto the frame that now starts the document: the rows
  // before it are committed and stop being addressable. Both positions shift by the same
  // amount, which is what keeps `row - historyDepth` equal to the real screen row; clamping
  // either one at zero would break that relation and every later move would land wrong.
  private rebaseToLiveRows(options: InlinePaintGeometry, archivedRowCount: number): void {
    const painted = this.memory;
    const width = Math.max(1, options.width);
    const height = Math.max(0, options.height);
    this.recordPaint(
      painted?.lines.slice(archivedRowCount) ?? [],
      width,
      height,
      (painted?.historyDepth ?? 0) - archivedRowCount,
      (painted?.penRow ?? archivedRowCount) - archivedRowCount,
    );
  }

  private recordPaint(
    lines: readonly string[],
    width: number,
    height: number,
    historyDepth: number,
    penRow: number,
  ): void {
    this.surfaceOpen = false;
    this.memory = { lines, width, height, historyDepth, penRow };
  }
}

function canReachLiveStart(
  previous: PaintMemory,
  { width, height }: InlinePaintGeometry,
  dividerCell?: string,
): boolean {
  const { lines, penRow, historyDepth } = previous;
  if (historyDepth !== lines.length - previous.height || penRow < 0 || penRow >= lines.length) {
    return false;
  }
  // Wider layouts can reveal content omitted by compact rows, even during a height cut.
  if (width > previous.width) return false;
  if (width === previous.width) return height < previous.height;
  // With reflow, only trust a height cut that reaches the old cursor.
  if (height > penRow - historyDepth) return false;

  // A divider can split once or stay intact. Moving by the shorter distance
  // clears it in both cases and leaves at most the empty spacer above it. Never
  // spend that spacer twice before re-establishing the native prefix.
  return (
    dividerCell !== undefined &&
    penRow === 2 &&
    lines[0] === "" &&
    stripAnsi(lines[1] ?? "").startsWith(dividerCell) &&
    stringWidth(lines[penRow] ?? "") <= width &&
    previous.width < 2 * width &&
    lines.length * 2 - 2 < height
  );
}

/** The caret's row among the emitted lines, or null when nothing owns one. */
function offsetCaret(
  caret: CaretPosition | null | undefined,
  liveRowOffset: number,
): CaretPosition | null {
  if (!caret || caret.row < 0) return null;
  return { row: liveRowOffset + caret.row, column: Math.max(0, caret.column) };
}

/**
 * Leaves the real cursor on the caret cell. The move is relative like every other move
 * here, and the tracked row follows it: a park the model does not record would throw
 * every later move off by exactly the park distance.
 */
function placeCaret(
  encoded: PaintPacket,
  caret: CaretPosition | null,
  height: number,
): PaintPacket {
  if (caret === null) return encoded;
  const movement = movePen(
    encoded.penRow - encoded.historyDepth,
    caret.row - encoded.historyDepth,
    height,
  );
  return {
    bytes: encoded.bytes + movement.bytes + "\r" + cursorForward(caret.column),
    historyDepth: encoded.historyDepth + movement.historyAdded,
    penRow: caret.row,
    atomicPending: encoded.atomicPending,
  };
}

function reseedSurface(
  lines: readonly string[],
  liveRowOffset: number,
  reset: string,
  { width, height, caret, transient, repeatDividers }: InlinePaintGeometry,
): PaintPacket {
  const history = encodeClearedHistory(lines.slice(0, liveRowOffset));
  const live = lines.slice(liveRowOffset).map(encodeClearedRow);
  if (repeatDividers && !transient && caret?.column === 2) {
    encodeLiveDividers(live, caret.row - liveRowOffset, width);
  }
  const bottomAnchors = height > 0 && live.length > 0 && lines.length <= height;
  const liveStart = bottomAnchors ? cursorPosition(height - live.length + 1, 1) : "\r\n";
  const separator = bottomAnchors || (history.length && live.length) ? liveStart : "";
  const bytes =
    reset + serializeRows(history) + separator + serializeRows(live, caret ? 0 : undefined);
  return {
    bytes,
    historyDepth: bottomAnchors ? lines.length - height : hiddenRowCount(lines.length, height),
    penRow: Math.max(0, lines.length - 1),
    atomicPending: true,
  };
}

type HistoryEditPolicy = "rewrite-visible" | "recover-visible" | "leave-in-history";

function chooseHistoryEditPolicy(
  historyDepth: number,
  incomingRowCount: number,
  height: number,
  changedSpan: { start: number; end: number },
): HistoryEditPolicy {
  if (changedSpan.start >= historyDepth) return "rewrite-visible";
  if (historyDepth > hiddenRowCount(incomingRowCount, height)) return "recover-visible";
  return changedSpan.end < historyDepth ? "leave-in-history" : "rewrite-visible";
}

/**
 * Repaints the document onto the rows the terminal can still reach, for the case where
 * a frame that had outgrown the screen collapses back. Its head has scrolled into
 * history and stopped being addressable, and an inline surface cannot pull it down
 * again. A destructive reset would answer that by wiping the scrollback the user is
 * reading and throwing their view to the top of it, so instead the document is
 * re-anchored on the first visible row and the rows it no longer fills are cleared
 * where they stand.
 */
function recoverReachableRows(input: {
  protectedStart: number | undefined;
  nextLines: readonly string[];
  priorRowCount: number;
  penRow: number;
  historyDepth: number;
  height: number;
}): PaintPacket {
  const screenRows = Math.max(1, input.height);
  const cursorScreenRow = Math.max(0, Math.min(screenRows - 1, input.penRow - input.historyDepth));
  let bytes = BEGIN_SYNCHRONIZED_OUTPUT + cursorUp(cursorScreenRow) + "\r";

  // Rows the collapsing document still holds below its new tail are vacated in place.
  const reachableOldRows = Math.min(
    screenRows,
    Math.max(0, input.priorRowCount - input.historyDepth),
  );
  const paintedRows = input.nextLines.length;
  const touchedRows = Math.max(paintedRows, reachableOldRows);

  let historyDepth = 0;
  for (let row = 0; row < touchedRows; row++) {
    if (row > 0) {
      bytes += "\r\n";
      if (row < paintedRows) historyDepth = extendHistoryDepth(historyDepth, row, input.height);
    }
    bytes += ERASE_LINE + rowText(input.nextLines[row] ?? "", row, input.protectedStart);
  }

  const penDestination = Math.max(0, paintedRows - 1);
  const overshootRows = Math.max(0, touchedRows - 1 - penDestination);
  if (overshootRows > 0) bytes += cursorUp(overshootRows);

  return { bytes, historyDepth, penRow: penDestination, atomicPending: true };
}

function appendRows(input: {
  protectedStart: number | undefined;
  appendedLines: readonly string[];
  priorRowCount: number;
  penRow: number;
  historyDepth: number;
  height: number;
}): PaintPacket {
  let historyDepth = input.historyDepth;
  let bytes = "";

  if (input.priorRowCount > 0) {
    const previousLastRow = input.priorRowCount - 1;
    const movement = movePen(
      input.penRow - historyDepth,
      previousLastRow - historyDepth,
      input.height,
    );
    bytes += movement.bytes + "\r\n";
    historyDepth += movement.historyAdded;
    historyDepth = extendHistoryDepth(historyDepth, previousLastRow + 1, input.height);
  }

  for (let index = 0; index < input.appendedLines.length; index++) {
    const row = input.priorRowCount + index;
    if (index > 0) {
      bytes += "\r\n";
      historyDepth = extendHistoryDepth(historyDepth, row, input.height);
    }
    bytes += ERASE_LINE + rowText(input.appendedLines[index] ?? "", row, input.protectedStart);
  }

  const penDestination = input.priorRowCount + input.appendedLines.length - 1;
  return {
    bytes,
    historyDepth: extendHistoryDepth(historyDepth, penDestination, input.height),
    penRow: Math.max(0, penDestination),
    atomicPending: false,
  };
}

function rewriteDamage(input: {
  protectedStart: number | undefined;
  previousLines: readonly string[];
  nextLines: readonly string[];
  penRow: number;
  changedSpanStart: number;
  changedSpanEnd: number;
  historyDepth: number;
  height: number;
}): PaintPacket {
  const priorRowCount = input.previousLines.length;
  let historyDepth = input.historyDepth;
  const movementTargetRow =
    input.changedSpanStart >= input.nextLines.length
      ? Math.max(0, input.nextLines.length - 1)
      : input.changedSpanStart;
  const movement = movePen(
    input.penRow - historyDepth,
    movementTargetRow - historyDepth,
    input.height,
  );
  let bytes = BEGIN_SYNCHRONIZED_OUTPUT + movement.bytes + "\r";
  historyDepth += movement.historyAdded;

  const visibleSpanEnd = Math.min(input.changedSpanEnd, input.nextLines.length - 1);
  let penDestination = movementTargetRow;
  for (let row = input.changedSpanStart; row <= visibleSpanEnd; row++) {
    const previous = input.previousLines[row];
    const next = input.nextLines[row] ?? "";
    if (previous === next) continue;

    // Skip unchanged rows only when a relative move costs less than line feeds.
    // Beyond the bottom edge movePen still scrolls each new row into place.
    const distance = row - penDestination;
    if (distance > 2) {
      const jump = movePen(penDestination - historyDepth, row - historyDepth, input.height);
      bytes += jump.bytes + "\r";
      historyDepth += jump.historyAdded;
    } else if (distance > 0) {
      bytes += "\r\n".repeat(distance);
      historyDepth = extendHistoryDepth(historyDepth, row, input.height);
    }
    penDestination = row;
    bytes += rewriteRow(previous, next, (text) => rowText(text, row, input.protectedStart));
  }

  if (priorRowCount > input.nextLines.length) {
    if (penDestination < input.nextLines.length - 1) {
      const moveDown = input.nextLines.length - 1 - penDestination;
      bytes += cursorDown(moveDown);
      penDestination = input.nextLines.length - 1;
    }

    const rowsToErase = priorRowCount - input.nextLines.length;
    if (input.changedSpanStart >= input.nextLines.length) {
      const eraseStep = input.nextLines.length === 0 ? 0 : 1;
      if (eraseStep > 0) bytes += cursorDown(eraseStep);
      for (let index = 0; index < rowsToErase; index++) {
        if (index > 0) bytes += cursorDown();
        bytes += "\r" + ERASE_LINE;
      }
      const returnDistance = Math.max(0, rowsToErase - 1 + eraseStep);
      if (returnDistance > 0) bytes += cursorUp(returnDistance);
    } else {
      for (let index = 0; index < rowsToErase; index++) bytes += "\r\n" + ERASE_LINE;
      bytes += cursorUp(rowsToErase);
    }
    penDestination = Math.max(0, input.nextLines.length - 1);
  }

  return {
    bytes,
    historyDepth: extendHistoryDepth(historyDepth, penDestination, input.height),
    penRow: Math.max(0, penDestination),
    atomicPending: true,
  };
}

function movePen(
  screenOrigin: number,
  screenTarget: number,
  height: number,
): { bytes: string; historyAdded: number } {
  const lastScreenRow = Math.max(0, height - 1);
  const reachableOrigin = Math.max(0, Math.min(lastScreenRow, screenOrigin));
  if (screenTarget > lastScreenRow) {
    const toEdge = lastScreenRow - reachableOrigin;
    const historyAdded = screenTarget - lastScreenRow;
    return {
      bytes: cursorDown(toEdge) + "\r\n".repeat(historyAdded),
      historyAdded,
    };
  }

  const verticalDelta = screenTarget - reachableOrigin;
  return {
    bytes: verticalDelta > 0 ? cursorDown(verticalDelta) : cursorUp(-verticalDelta),
    historyAdded: 0,
  };
}

function changedSpanBounds(
  previousLines: readonly string[],
  nextLines: readonly string[],
  onCompareRow?: (row: number) => void,
): { start: number; end: number } {
  const rowCount = Math.max(previousLines.length, nextLines.length);
  let start = -1;
  let end = -1;
  for (let row = 0; row < rowCount; row++) {
    onCompareRow?.(row);
    // A row past the painted document does not exist on screen yet, so it must
    // be written even when its text matches the blank we would read for it —
    // skipping it would leave the model believing in rows the terminal never
    // created, and every later position would resolve one row too high.
    const beyondPaintedDocument = row >= previousLines.length;
    if (!beyondPaintedDocument && previousLines[row] === nextLines[row]) continue;
    if (start === -1) start = row;
    end = row;
  }
  return { start, end };
}

function extendsRows(
  previousLines: readonly string[],
  nextLines: readonly string[],
  onCompareRow?: (row: number) => void,
): boolean {
  if (nextLines.length <= previousLines.length) return false;
  for (let row = 0; row < previousLines.length; row++) {
    onCompareRow?.(row);
    if (previousLines[row] !== nextLines[row]) return false;
  }
  return true;
}

function rowsUnchanged(
  previousLines: readonly string[],
  nextLines: readonly string[],
  onCompareRow?: (row: number) => void,
): boolean {
  if (previousLines.length !== nextLines.length) return false;
  for (let row = 0; row < previousLines.length; row++) {
    onCompareRow?.(row);
    if (previousLines[row] !== nextLines[row]) return false;
  }
  return true;
}

/**
 * Every row goes out as exactly one physical row. A row wider than the terminal
 * soft-wraps onto a row no move here counts, so each later repaint lands one row
 * off: the stale copy stays above and the overflow overwrites the row below.
 */
function fitRowsToWidth(lines: readonly string[], width: number): string[] {
  return lines.map((line) => cellClip(line, width));
}

// The pane can narrow before the PTY reports it. A wrap anywhere in the live
// frame breaks relative moves. Keep both mode changes in one write.
function withoutWrap(text: string): string {
  return AUTO_WRAP_OFF + text + AUTO_WRAP_ON;
}

// Diffs may skip either edge of the tail, so guard only text actually emitted.
function rowText(text: string, row: number, protectedStart: number | undefined): string {
  return text && protectedStart !== undefined && row >= protectedStart ? withoutWrap(text) : text;
}

function serializeRows(lines: readonly string[], protectedStart?: number): string {
  if (protectedStart === undefined || protectedStart >= lines.length) return lines.join("\r\n");
  if (protectedStart === 0) return withoutWrap(lines.join("\r\n"));
  const prefix = lines.slice(0, protectedStart).join("\r\n");
  return prefix + "\r\n" + withoutWrap(lines.slice(protectedStart).join("\r\n"));
}

function hiddenRowCount(lineCount: number, height: number): number {
  return Math.max(0, lineCount - height);
}

function extendHistoryDepth(historyDepth: number, documentRow: number, height: number): number {
  if (height <= 0) return historyDepth;
  return Math.max(historyDepth, documentRow - height + 1);
}
