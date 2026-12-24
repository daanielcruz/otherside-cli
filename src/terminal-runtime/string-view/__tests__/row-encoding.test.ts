import { describe, expect, test } from "bun:test";
import { ModelTerminal } from "@/terminal-runtime/string-view/__tests__/model-terminal.ts";
import { InlineRowPainter } from "@/terminal-runtime/string-view/row-emitter.js";
import {
  encodeClearedHistory,
  encodeClearedRow,
  rewriteRow,
} from "@/terminal-runtime/string-view/row-encoding.js";
import {
  BEGIN_SYNCHRONIZED_OUTPUT,
  cursorDown,
  cursorForward,
  cursorUp,
  END_SYNCHRONIZED_OUTPUT,
  ERASE_LINE,
} from "@/terminal-runtime/terminal/control-sequences.js";
import { sgr } from "@/terminal-runtime/terminal/graphic-rendition.js";
import { AUTO_WRAP_OFF, AUTO_WRAP_ON } from "@/terminal-runtime/terminal/private-modes.js";

function ink(text: string, index = 74): string {
  return sgr(38, 5, index) + text + sgr(39);
}

function bold(text: string): string {
  return sgr(1) + text + sgr(22);
}

function dim(text: string): string {
  return sgr(2) + text + sgr(22);
}

const suffix = " " + ink("Running") + ink("… ") + ink("(12s · ↓ 4k tokens)", 246);

describe("rewriteRow", () => {
  test("repaints only the glyph and closes both attributes before moving the caret", () => {
    const painter = new InlineRowPainter();
    const options = { width: 80, height: 10, caret: { row: 1, column: 2 } };
    painter.emit([ink(bold("◰")) + suffix, "prompt"], options);
    for (const glyph of ["◱", "◲", "◳", "◰"]) {
      const lines = [ink(bold(glyph)) + suffix, "prompt"];
      expect(painter.emit(lines, options).bytes).toBe(
        BEGIN_SYNCHRONIZED_OUTPUT +
          cursorUp() +
          "\r" +
          sgr(1, 38, 5, 74) +
          glyph +
          sgr(22, 39) +
          cursorDown() +
          "\r" +
          cursorForward(2) +
          END_SYNCHRONIZED_OUTPUT,
      );
      expect(painter.emit(lines, options).bytes).toBe("");
    }
  });

  test("protects both partial and complete footer writes, never the erase or history", () => {
    const painter = new InlineRowPainter();
    const geometry = { width: 80, height: 10, caret: { row: 0, column: 2 } };
    painter.emitFrame(["> "], geometry);
    const original = ink("aa") + suffix;
    const appended = painter.emitFrame(["> ", original], geometry).bytes;
    expect(appended).toContain(ERASE_LINE + AUTO_WRAP_OFF + original + AUTO_WRAP_ON);
    const partial = painter.emitFrame(["> ", ink("bb") + suffix], geometry).bytes;
    expect(partial).toContain(AUTO_WRAP_OFF + ink("bb") + AUTO_WRAP_ON);
    expect(partial).not.toContain(ERASE_LINE);
    expect(partial).not.toContain(suffix);
    const committed = painter.commitScrollback(["entry"], ["> ", original], geometry).bytes;
    expect(committed).toContain(ERASE_LINE + "entry\r\n" + ERASE_LINE + AUTO_WRAP_OFF);
    expect(committed).toContain(ERASE_LINE + AUTO_WRAP_OFF + original + AUTO_WRAP_ON);
  });

  test("moves the highlight across split runs without repainting the remaining text", () => {
    const before = ink(bold("Ru"), 153) + ink("nning");
    const after = ink("Ru") + ink(bold("nni"), 153) + ink("ng");
    expect(rewriteRow(before + suffix, after + suffix)).toBe(
      sgr(38, 5, 74) +
        "Ru" +
        sgr(1, 38, 5, 153) +
        "nni" +
        sgr(22) +
        sgr(38, 5, 74) +
        "ng" +
        sgr(39),
    );
  });

  test("skips closed runs and repaints the same cells even when the pane narrows", () => {
    const lead = ink(bold("◰")) + " ";
    const before = lead + ink("old") + suffix;
    const changed = ink(bold("new"), 153);
    const after = [lead + changed + suffix, "> "] as const;
    const options = { width: 80, height: 4, caret: { row: 1, column: 2 } };
    const painter = new InlineRowPainter();
    const initial = painter.emitFrame([before, "> "], options).bytes;
    const update = painter.emitFrame(after, options).bytes;
    const middle = cursorForward(2) + sgr(1, 38, 5, 153) + "new" + sgr(22, 39);
    expect(update).toBe(
      BEGIN_SYNCHRONIZED_OUTPUT +
        cursorUp() +
        "\r" +
        AUTO_WRAP_OFF +
        middle +
        AUTO_WRAP_ON +
        cursorDown() +
        "\r" +
        cursorForward(2) +
        END_SYNCHRONIZED_OUTPUT,
    );
    expect(painter.emitFrame(after, options).bytes).toBe("");

    for (const columns of [80, 4]) {
      const terminal = new ModelTerminal(4, 0, [], columns);
      terminal.feed(initial);
      terminal.feed(update);
      const control = new ModelTerminal(4, 0, [], columns);
      const replay = columns === options.width ? after[0] : before + "\r" + lead + changed;
      control.feed(AUTO_WRAP_OFF + replay + "\r\n> " + AUTO_WRAP_ON);
      expect(terminal.visible()).toEqual(control.visible());
      expect(terminal.cursorRow()).toBe(control.cursorRow());
      expect(terminal.cursorColumn()).toBe(control.cursorColumn());
      expect(terminal.scrollback()).toEqual([]);
    }
  });

  test("only jumps when cheaper in UTF-8 than replaying the merged style", () => {
    const update = (text: string) =>
      rewriteRow(ink(text) + ink("a") + suffix, ink(text) + ink("b") + suffix);
    expect(update("x")).toBe(ink("xb"));
    expect(update("abcd")).toBe(ink("abcdb"));
    expect(update("õõõ")).toBe(cursorForward(3) + ink("b"));
  });

  test("requires matching styles and a proven cell boundary on both rows", () => {
    const lead = dim("label") + " ";
    const next = lead + ink("x") + suffix;
    expect(rewriteRow(bold("label") + " " + ink("y") + suffix, next)).toBe(lead + ink("x"));
    expect(rewriteRow(lead + ink("yy") + suffix, next)).toBe(ERASE_LINE + next);
    for (const shared of [ink("·"), ink("界"), ink("\u1100") + dim("\u1161"), ink("e\u0301")]) {
      const after = shared + ink("x") + suffix;
      expect(rewriteRow(shared + ink("y") + suffix, after)).toBe(ERASE_LINE + after);
    }
  });

  test("does not reuse a suffix with different ink or a different starting cell", () => {
    const next = ink("b") + suffix;
    for (const previous of [undefined, ink("界") + suffix]) {
      expect(rewriteRow(previous, next)).toBe(ERASE_LINE + next);
    }
    const recolored = ink("b") + " " + ink("Running", 83);
    expect(rewriteRow(ink("a") + " " + ink("Running"), recolored)).toBe(ERASE_LINE + recolored);
  });

  test("a fully rewritten row restores weight and color before unstyled cells", () => {
    const next = ink(bold("heavy")) + ink("regular", 83) + ink(dim("light"), 92) + " " + ink("end");
    expect(rewriteRow(ink("old"), next)).toBe(
      ERASE_LINE +
        sgr(1, 38, 5, 74) +
        "heavy" +
        sgr(22) +
        sgr(38, 5, 83) +
        "regular" +
        sgr(2, 38, 5, 92) +
        "light" +
        sgr(22, 39) +
        " " +
        ink("end"),
    );
  });

  test("keeps plain and unambiguous BMP prefixes byte-exact before a styled suffix", () => {
    for (const prefix of ["abc", "◲ x", "õ12"]) {
      expect(rewriteRow(ink("old") + suffix, ink(prefix) + suffix)).toBe(ink(prefix));
    }
  });

  test("rejects unsafe prefixes even when their UTF-16 lengths match on both sides", () => {
    const prefixes = ["·", "\u1161", "\uffa0", "\u2600", "\u{1d400}", "界\u1161", "\u1100\u1161"];
    for (const prefix of prefixes) {
      const safe = ink("x".repeat(prefix.length)) + suffix;
      const unsafe = ink(prefix) + suffix;
      expect(rewriteRow(safe, unsafe)).toBe(ERASE_LINE + unsafe);
      expect(rewriteRow(unsafe, safe)).toBe(ERASE_LINE + safe);
    }
  });

  test("rejects a cut inside a grapheme even across style boundaries", () => {
    const tail = ink("\u1161") + suffix;
    const next = ink("\u1102") + tail;
    expect(rewriteRow(ink("\u1100") + tail, next)).toBe(ERASE_LINE + next);
  });

  test("rejects ambiguous widths, controls and unbalanced styles on either side", () => {
    for (const unsafe of [
      "·",
      "e\u0301",
      "\u200d",
      "\r",
      "\t",
      "\x1b[2K",
      "\x1b]8;;url\x07link\x1b]8;;\x07",
      sgr(48, 5, 42) + "a" + sgr(49),
      sgr(7) + "a" + sgr(27),
      sgr(1) + "a",
      ink("a", 256),
    ]) {
      const ordinary = ink("a") + suffix;
      const other = ink(unsafe) + suffix;
      expect(rewriteRow(ordinary, other)).toBe(ERASE_LINE + other);
      expect(rewriteRow(other, ordinary)).toBe(ERASE_LINE + ordinary);
    }
  });
});

describe("repeating live dividers", () => {
  const geometry = { width: 24, height: 12, caret: { row: 2, column: 2 }, repeatDividers: true };
  const divider = ink("─".repeat(24));
  const top = ink("─".repeat(17)) + " " + ink(bold("test"), 83) + " " + ink("─");
  const frame = ["", top, "❯\u00a0 ", divider, "status"];
  const repeat = /─\x1b\[(\d+)b/g;

  test("only encodes paired rules inside the guarded live portion of a reset", () => {
    const painter = new InlineRowPainter();
    const history = [divider, top, " ".repeat(24)];
    const first = painter.paintScrollback(history, frame, geometry);
    expect(first.bytes).not.toMatch(repeat);
    const reset = painter.paintScrollback(history, frame, geometry, true);
    const literal = painter.paintScrollback(
      history,
      frame,
      { ...geometry, repeatDividers: false },
      true,
    );
    expect(reset.bytes.match(repeat)).toEqual(["─\x1b[16b", "─\x1b[23b"]);
    expect(reset.bytes).toContain(history.join("\r\n"));
    const start = reset.bytes.indexOf(AUTO_WRAP_OFF);
    const end = reset.bytes.indexOf(AUTO_WRAP_ON);
    expect(start).toBeGreaterThan(reset.bytes.indexOf(history.join("\r\n")));
    expect(reset.bytes.slice(start, end).match(repeat)).toHaveLength(2);
    expect(reset.bytes.replace(repeat, (_, n) => "─".repeat(Number(n) + 1))).toBe(literal.bytes);
    expect(painter.emitFrame(frame, geometry).bytes).toBe("");
    expect(painter.emitFrame(frame.with(1, divider), geometry).bytes).not.toMatch(repeat);
    expect(painter.beginSurface(history, 24, 1, 1).bytes).not.toMatch(repeat);
    expect(painter.finishSurface(frame, geometry)).not.toMatch(repeat);
  });

  test("a two-cell rule is cheaper to keep literal even in a paired layout", () => {
    const rule = ink("──");
    const header = rule + " " + ink(bold("test"), 83) + " " + ink("─");
    const painter = new InlineRowPainter();
    const reset = painter.emitFrame(["", header, frame[2]!, ink("─".repeat(9))], {
      ...geometry,
      width: 9,
      reseed: true,
    });
    expect(reset.bytes).toContain(header);
    expect(reset.bytes.match(repeat)).toEqual(["─\x1b[8b"]);
  });

  test("keeps data, unknown styles, links, spaces and unguarded rows literal", () => {
    const link = `\x1b]8;;${"─".repeat(24)}\x07${divider}\x1b]8;;\x07`;
    for (const rows of [
      frame.with(0, "text"),
      frame.with(1, link),
      frame.with(1, "─".repeat(24)),
      frame.with(2, "> " + "─".repeat(18)),
      frame.with(3, ink(" ".repeat(24))),
      frame.with(3, ink("─".repeat(23))),
      frame.with(3, ink("─".repeat(24), 75)),
    ]) {
      const painter = new InlineRowPainter();
      const reset = painter.emitFrame(rows, { ...geometry, reseed: true });
      expect(reset.bytes).not.toMatch(repeat);
    }
    for (const options of [{ caret: null }, { transient: true }, { repeatDividers: false }]) {
      const painter = new InlineRowPainter();
      expect(painter.emitFrame(frame, { ...geometry, ...options, reseed: true }).bytes).not.toMatch(
        repeat,
      );
    }
  });
});

describe("right-aligned numbers", () => {
  const gap = " ".repeat(12);

  test("replays an ambiguous glyph and skips only the unchanged ASCII before a growing number", () => {
    const lead = "  " + dim("○ ");
    const prefix = lead + dim("task");
    const initial = prefix + gap + dim("9s · 24 tokens");
    const next = prefix + gap.slice(1) + dim("10s · 24 tokens");
    const painter = new InlineRowPainter();
    const options = { width: 80, height: 10, caret: { row: 0, column: 0 } };
    painter.emitFrame([initial], options);
    const partial = painter.emitFrame([next], options).bytes;
    expect(partial).toContain(AUTO_WRAP_OFF + lead + cursorForward(15) + dim("10") + AUTO_WRAP_ON);
    expect(partial).not.toContain(ERASE_LINE);
    expect(painter.emitFrame([next], options).bytes).toBe("");
    const shrink = painter.emitFrame([initial], options).bytes;
    expect(shrink).toContain(ERASE_LINE + AUTO_WRAP_OFF);
    expect(shrink).toContain(cursorForward(12) + dim("9s · 24 tokens") + AUTO_WRAP_ON);
  });

  for (const [name, left, right] of [
    ["Hangul jamo", "\u1100", "\u1161"],
    ["regional indicators", "\u{1f1e6}", "\u{1f1e7}"],
  ] as const) {
    test(`keeps ${name} separated across a reset and a counter update`, () => {
      for (const lead of [dim(left) + dim(right), ink(left) + ink(right), dim(left + right)]) {
        const painter = new InlineRowPainter();
        const terminal = new ModelTerminal(4, 0, [], 40);
        const options = { width: 40, height: 4, caret: { row: 1, column: 2 } };
        const prefix = lead + dim("task") + "        ";
        const frame = (n: number) => [prefix + dim(`${n}s`), "> draft"];
        const control = new ModelTerminal(4, 2, [], 40);
        painter.invalidateTerminalMemory();
        terminal.feed(painter.paintScrollback([], frame(8), options).bytes);
        control.feed(frame(8).join("\r\n"));
        expect(terminal.visible()).toEqual(control.visible());
        const update = painter.emitFrame(frame(9), options).bytes;
        expect(update).toContain(ERASE_LINE + AUTO_WRAP_OFF + frame(9)[0] + AUTO_WRAP_ON);
        terminal.feed(update);
        control.feed(cursorUp() + "\r" + ERASE_LINE + frame(9).join("\r\n"));
        expect(terminal.visible()).toEqual(control.visible());
        expect(terminal.cursorRow()).toBe(3);
        expect(terminal.cursorColumn()).toBe(2);
      }
    });
  }

  test("keeps a marker followed by a space and an ASCII label eligible for digit updates", () => {
    for (const marker of ["○", "\u23fa"]) {
      const lead = dim(`${marker} `);
      const prefix = lead + dim("task") + gap;
      expect(encodeClearedRow(prefix + dim("8s"))).toBe(
        dim(`${marker} task`) + cursorForward(12) + dim("8s"),
      );
      expect(rewriteRow(prefix + dim("8s"), prefix + dim("9s"))).toBe(
        lead + cursorForward(16) + dim("9"),
      );
    }
  });

  test("requires an unchanged prefix, attributes, digit endpoint and suffix", () => {
    const original = dim("task") + gap + dim("7s");
    expect(rewriteRow(original, dim("task") + gap + dim("8s"))).toBe(cursorForward(16) + dim("8"));
    for (const changed of [
      dim("jobs") + gap + dim("8s"),
      dim("task") + gap + dim("8m"),
      dim("task") + gap + dim("10s"),
      dim("task") + gap + bold("8s"),
      dim("task") + gap + dim("8\u0301s"),
      dim("task") + gap + sgr(2) + "8s" + sgr(0),
      dim("task") + ink(gap) + dim("8s"),
    ]) {
      expect(rewriteRow(original, changed)).toStartWith(ERASE_LINE);
    }
  });
});

describe("encodeClearedRow", () => {
  const gap = " ".repeat(32);

  test("shares foreground across cursor-only indentation only on synchronous reset", () => {
    const rows = [gap + ink("  a"), gap + ink(" b "), gap + ink("c", 42), "plain"];
    const encoded = [
      cursorForward(32) + sgr(38, 5, 74) + "  a",
      cursorForward(32) + " b " + sgr(39),
      cursorForward(32) + ink("c", 42),
      "plain",
    ];
    expect(encodeClearedHistory(rows)).toEqual(encoded);
    const painter = new InlineRowPainter();
    const options = { width: 80, height: 4 };
    expect(painter.paintScrollback(rows, ["live"], options).bytes).toBe(
      [...rows, "live"].join("\r\n"),
    );
    const reset = painter.paintScrollback(rows, ["live"], options, true);
    expect(reset.bytes).toContain([...encoded, "live"].join("\r\n"));
    expect(painter.beginSurface(rows, 80, 4, 1).bytes).toEndWith(rows.join("\x1bE"));
    expect(rows[0]).toBe(gap + ink("  a"));
  });

  test("keeps literal indentation, unknown styles, and colored blanks intact", () => {
    const first = gap + ink("x");
    for (const row of [" " + ink("x"), gap + ink(sgr(3) + "x" + sgr(23)), gap + sgr(7) + "x"]) {
      expect(encodeClearedHistory([first, row])).toEqual([cursorForward(32) + ink("x"), row]);
    }
    const wide = gap + ink("界");
    expect(encodeClearedHistory([first, wide])).toEqual([first, wide].map(encodeClearedRow));
    expect(encodeClearedRow(ink(" ") + ink("text"))).toBe(ink(" text"));
    expect(encodeClearedRow(dim("a") + dim(" b"))).toBe(dim("a b"));
    expect(encodeClearedRow(dim("a") + bold("b"))).toBe(dim("a") + bold("b"));
    expect(encodeClearedRow(dim("a") + " " + dim("b"))).toBe(dim("a") + " " + dim("b"));
  });

  test("advances through only unstyled internal or leading gaps after erase", () => {
    const row = gap + ink("label") + gap + bold("count") + gap;
    expect(encodeClearedRow(row)).toBe(
      cursorForward(32) + ink("label") + cursorForward(32) + bold("count") + gap,
    );
    const painter = new InlineRowPainter();
    const geometry = { width: 120, height: 8 };
    expect(painter.emit([row], geometry).bytes).toBe(row);
    expect(painter.emit([row], { ...geometry, reseed: true }).bytes).toContain(
      encodeClearedRow(row),
    );
    expect(painter.emit([row], geometry).bytes).toBe("");
  });

  test("leaves archived bytes and the styled cell after a reset intact", () => {
    const painter = new InlineRowPainter();
    const row = ink(bold("label")) + gap + sgr(7) + " " + sgr(27);
    expect(encodeClearedRow(row)).toBe(row);
    const plainGap = ink(bold("label")) + gap + ink(" ");
    expect(encodeClearedRow(plainGap)).toBe(ink(bold("label")) + cursorForward(32) + ink(" "));
    expect(painter.beginSurface([plainGap], 80, 1).bytes).toEndWith(plainGap);
  });

  test("never advances over dirty cells while reusing a suffix", () => {
    const before = bold("item") + "x".repeat(32);
    const after = bold("item") + gap;
    expect(rewriteRow(before + ink("1"), after + ink("1"))).toBe(after);
    expect(rewriteRow(before + ink("1"), after + ink("2"))).toBe(
      ERASE_LINE + bold("item") + cursorForward(32) + ink("2"),
    );
  });

  test("never skips decorated blanks, unknown controls or trailing padding", () => {
    for (const row of [
      gap,
      "text" + gap,
      ink(gap) + "end",
      bold(gap) + "end",
      gap + sgr(7) + "end",
      gap + "\x1b]0;title\x07",
    ]) {
      expect(encodeClearedRow(row)).toBe(row);
    }
  });
});
