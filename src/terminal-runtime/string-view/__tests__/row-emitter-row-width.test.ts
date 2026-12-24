import { describe, expect, test } from "bun:test";
import { ModelTerminal } from "@/terminal-runtime/string-view/__tests__/model-terminal.ts";
import { InlineRowPainter } from "@/terminal-runtime/string-view/row-emitter.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";

const WIDTH = 40;
const HEIGHT = 14;
const SPINNER_GLYPHS = ["◳", "◲", "◱", "◰"];
const PANEL = ["", "  Which color do you prefer?", "  ❯ 1. Red", "    2. Blue", ""];
const PROMPT = ["❯ answer", "  status"];

/** A spinner row wider than the terminal, the way a long reasoning title renders. */
function spinnerRow(frame: number): string {
  const glyph = SPINNER_GLYPHS[frame % SPINNER_GLYPHS.length];
  return `${glyph} Adjusting the question call… (16s · ↓ ${183 + frame * 3} tokens · reasoned for 5s)`;
}

/** Feeds each frame through the painter into a terminal that soft-wraps at WIDTH. */
class LiveSurface {
  private readonly painter = new InlineRowPainter();
  readonly terminal = new ModelTerminal(HEIGHT, 0, [], WIDTH);

  paint(frame: readonly string[]): void {
    const caret = { row: frame.length - PROMPT.length, column: 8 };
    this.terminal.feed(
      this.painter.emitFrame(frame, { width: WIDTH, height: HEIGHT, caret }).bytes,
    );
  }

  rowsContaining(text: string): string[] {
    return this.terminal.visible().filter((row) => row.includes(text));
  }
}

describe("a pane narrower than its reported width", () => {
  const geometry = { width: 132, height: 45, caret: { row: 1, column: 7 } };
  const history = Array.from({ length: 45 }, (_, row) => `settled ${row}`);
  const footer = ["─".repeat(132), "status".padEnd(132, ".")];
  const frame = ["", "> draft", ...footer];

  for (const route of ["chunked", "synchronous", "first"]) {
    test(`${route} paint keeps the next edit on the prompt when two footer rows overflow`, () => {
      const painter = new InlineRowPainter();
      const terminal = new ModelTerminal(32, 0, [], 111);
      if (route === "chunked") {
        terminal.feed(painter.beginSurface(history, geometry.width, geometry.height, 1).bytes);
        terminal.feed(painter.finishSurface(frame, geometry, ["settled late"]));
      } else {
        if (route === "synchronous") painter.invalidateTerminalMemory();
        terminal.feed(painter.paintScrollback([...history, "settled late"], frame, geometry).bytes);
      }
      expect(terminal.visible()[terminal.cursorRow()]).toBe("> draft");
      expect(terminal.visible().slice(-5, -3)).toEqual(["settled late", ""]);
      terminal.feed(
        painter.emitFrame(["", "> draftxyz", ...footer], {
          ...geometry,
          caret: { row: 1, column: 10 },
        }).bytes,
      );
      expect(terminal.visible().filter((row) => row.includes("draft"))).toEqual(["> draftxyz"]);
      expect(terminal.cursorColumn()).toBe(10);
      terminal.feed(`\r${"x".repeat(111)}y`);
      expect(terminal.visible()[terminal.cursorRow()]).toStartWith("y");
    });
  }

  test("a live diff above the caret leaves no wrapped copy after a small height cut", () => {
    const terminal = new ModelTerminal(9, 0, [], 12);
    const painter = new InlineRowPainter();
    const reported = { width: 16, height: 10, caret: { row: 1, column: 3 } };
    const settled = ["1", "2", "3", "4", "5", "6"];
    const rows = ["running", "> a", "rule", "mode"];
    const initial = painter.paintScrollback(settled, rows, reported);
    expect(initial.bytes).toStartWith(settled.join("\r\n") + "\r\n\x1b[?7lrunning");
    terminal.feed(initial.bytes);
    terminal.feed(painter.emitFrame(rows.with(0, "running 12345678"), reported).bytes);
    const next = rows.with(0, "done");
    const resized = painter.resizeFrame(next, { ...reported, height: 9 });
    expect(resized).toBeDefined();
    terminal.feed(resized!.bytes);
    expect(terminal.visible()).toEqual([...settled.slice(1), ...next]);
    expect(terminal.cursorRow()).toBe(6);
  });

  test("a footer-only diff returns to the unchanged caret without wrapping", () => {
    const painter = new InlineRowPainter();
    const terminal = new ModelTerminal(32, 0, [], 111);
    terminal.feed(painter.emitFrame(["", "> draft", "rule", "status"], geometry).bytes);
    const update = painter.emitFrame(frame, geometry).bytes;
    expect(update).not.toContain("draft");
    terminal.feed(update);
    expect(terminal.visible()[terminal.cursorRow()]).toBe("> draft");
  });

  test("a native-prefix resize also protects the caret on a narrower pane", () => {
    const painter = new InlineRowPainter();
    const terminal = new ModelTerminal(32, 0, [], 111);
    terminal.feed(painter.paintScrollback(history, frame, geometry).bytes);
    const resized = painter.resizeFrame(frame, { ...geometry, height: 32 });
    expect(resized).toBeDefined();
    terminal.feed(resized!.bytes);
    expect(terminal.visible()[terminal.cursorRow()]).toBe("> draft");
    expect(terminal.cursorRow() + 1).toBe(painter.parkedScreenRow() ?? -1);
  });
});

describe("small height cuts above a stable footer", () => {
  const geometry = { width: WIDTH, height: 10, caret: { row: 1, column: 7 } };
  const history = Array.from({ length: 10 }, (_, row) => `settled ${row}`);
  const frame = ["rule", "> draft", "status", "mode", "hint"];

  for (const shift of [0, 2]) {
    test(`restores the bottom frame after the terminal scrolls ${shift} rows`, () => {
      const painter = new InlineRowPainter();
      painter.paintScrollback(history, frame, geometry);
      const height = 8;
      const previous = [...history, ...frame].slice(-geometry.height);
      const terminal = new ModelTerminal(height, 6 - shift, previous.slice(shift), WIDTH);
      const cut = { ...geometry, height };
      const resized = painter.resizeFrame(frame, cut);
      expect(resized).toBeDefined();
      expect(resized!.bytes).not.toContain("\x1b[3J");
      expect(resized!.bytes).not.toContain("settled");
      terminal.feed(resized!.bytes);
      expect(terminal.visible()).toEqual([...history, ...frame].slice(-height));
      expect(terminal.cursorRow()).toBe(4);
      expect(painter.parkedScreenRow()).toBe(5);
      terminal.feed(painter.emitFrame(frame.with(1, "> other"), cut).bytes);
      expect(terminal.visible()[4]).toBe("> other");
    });
  }

  test("requires a bottom anchor, a height cut, stable width and stable caret row", () => {
    const painter = new InlineRowPainter();
    const cut = { ...geometry, height: 9 };
    painter.paintScrollback([], frame, geometry);
    expect(painter.resizeFrame(frame, cut)).toBeUndefined();
    painter.paintScrollback(history, frame, geometry, true);
    expect(painter.resizeFrame(frame, { ...geometry, height: 11 })).toBeUndefined();
    expect(painter.resizeFrame(frame, { ...geometry, width: 39 })).toBeUndefined();
    expect(painter.resizeFrame(frame, { ...cut, width: 39 })).toBeUndefined();
    expect(painter.resizeFrame(frame.slice(1), cut)).toBeUndefined();
    expect(painter.resizeFrame(frame, { ...cut, caret: { row: 2, column: 0 } })).toBeUndefined();
  });
});

describe("rows wider than the terminal", () => {
  test("an over-wide spinner row is repainted in place instead of stacking over the panel", () => {
    const surface = new LiveSurface();

    for (let frame = 0; frame < 4; frame++) {
      surface.paint([spinnerRow(frame), ...PANEL, ...PROMPT]);
    }

    const screen = surface.terminal.visible();
    expect(surface.rowsContaining("Adjusting")).toHaveLength(1);
    expect(screen[0]).toStartWith(`${SPINNER_GLYPHS[3]} Adjusting`);
    expect(screen.slice(1, 1 + PANEL.length + PROMPT.length)).toEqual([...PANEL, ...PROMPT]);
  });

  test("closing a panel under an over-wide row leaves none of its rows behind", () => {
    const surface = new LiveSurface();
    surface.paint([spinnerRow(0), ...PANEL, ...PROMPT]);
    surface.paint([spinnerRow(1), ...PANEL, ...PROMPT]);

    surface.paint([spinnerRow(2), "", ...PROMPT]);

    const screen = surface.terminal.visible();
    expect(surface.rowsContaining("Adjusting")).toHaveLength(1);
    expect(surface.rowsContaining("Which color")).toEqual([]);
    expect(screen.slice(1, 2 + PROMPT.length)).toEqual(["", ...PROMPT]);
  });

  test("wide glyphs count as two cells when a row is fitted to the width", () => {
    const surface = new LiveSurface();
    // Fewer code units than the width, but twice as many cells.
    const wideRow = (frame: number) => `${"界".repeat(24)} ${frame}`;

    for (let frame = 0; frame < 3; frame++) surface.paint([wideRow(frame), ...PANEL, ...PROMPT]);

    const screen = surface.terminal.visible();
    expect(surface.rowsContaining("界")).toHaveLength(1);
    expect(stringWidth(screen[0] ?? "")).toBeLessThanOrEqual(WIDTH);
    expect(screen.slice(1, 1 + PANEL.length + PROMPT.length)).toEqual([...PANEL, ...PROMPT]);
  });

  test("a regenerated surface anchors its live frame below an over-wide settled row", () => {
    const height = 6;
    const painter = new InlineRowPainter();
    const terminal = new ModelTerminal(height, 0, [], WIDTH);
    const geometry = { width: WIDTH, height };
    const settled = [`⏺ ${"settled output ".repeat(4)}`, "  one", "  two", "  three"];
    terminal.feed(painter.paintScrollback([], PROMPT, geometry).bytes);

    terminal.feed(painter.paintScrollback(settled, PROMPT, geometry, true).bytes);

    expect(terminal.visible().slice(1)).toEqual(["  one", "  two", "  three", ...PROMPT]);
  });

  test("the cursor the terminal holds agrees with the row the painter parked on", () => {
    const painter = new InlineRowPainter();
    const terminal = new ModelTerminal(HEIGHT, 0, [], WIDTH);
    const geometry = { width: WIDTH, height: HEIGHT, caret: { row: 6, column: 8 } };

    for (let frame = 0; frame < 3; frame++) {
      terminal.feed(painter.emitFrame([spinnerRow(frame), ...PANEL, ...PROMPT], geometry).bytes);
    }

    expect(terminal.cursorRow() + 1).toBe(painter.parkedScreenRow() ?? -1);
  });
});
