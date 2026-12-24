import { expect, test } from "bun:test";
import { ModelTerminal } from "@/terminal-runtime/string-view/__tests__/model-terminal.ts";
import { InlineRowPainter } from "@/terminal-runtime/string-view/row-emitter.js";

const history = Array.from({ length: 24 }, (_, i) => `row ${i}`);
const prompt = ["> draft", "status"];
const menu = ["choice 1", "choice 2", ...prompt];
const geometry = { width: 30, height: 8, caret: { row: 0, column: 2 } };
const popup = { ...geometry, transient: true, caret: { row: 2, column: 2 } };

function setup(rows: string[] = history) {
  const painter = new InlineRowPainter();
  const terminal = new ModelTerminal(geometry.height);
  terminal.feed(painter.paintScrollback(rows, prompt, geometry).bytes);
  function paint({ bytes }: { bytes: string }) {
    expect(bytes).not.toContain("\x1b[3J");
    expect(bytes).not.toContain("\x1b[2J");
    terminal.feed(bytes);
    expect(painter.parkedScreenRow()).toBe(terminal.cursorRow() + 1);
    return terminal.visible();
  }
  return { painter, terminal, paint };
}

test("a full-height panel keeps the newest rows above it and lends them back as it closes twice", () => {
  const { painter, paint } = setup();
  const visible = history.slice(-6);
  const panel = ["heading", "line", "more", "end", ...menu];
  for (let cycle = 0; cycle < 2; cycle++) {
    expect(paint(painter.emitFrame(menu, popup))).toEqual([...visible.slice(-4), ...menu]);
    expect(paint(painter.emitFrame(panel, popup))).toEqual(panel);
    expect(paint(painter.emitFrame(menu, popup))).toEqual([...visible.slice(-4), ...menu]);
    expect(paint(painter.emitFrame(prompt, geometry))).toEqual([...visible, ...prompt]);
  }
});

test("a panel over a long reply keeps its last rows in view and native history intact", () => {
  const { painter, terminal, paint } = setup();
  const before = terminal.visible();
  const native = terminal.scrollback();
  const panel = ["heading", "choice 1", "choice 2", ...prompt];
  const taller = ["heading", "detail 1", "detail 2", "choice 1", "choice 2", ...prompt];
  expect(paint(painter.emitFrame(panel, popup))).toEqual([...before.slice(3, 6), ...panel]);
  expect(paint(painter.emitFrame(taller, popup))).toEqual([...before.slice(5, 6), ...taller]);
  expect(paint(painter.emitFrame(panel, popup))).toEqual([...before.slice(3, 6), ...panel]);
  expect(terminal.scrollback()).toEqual(native);
  expect(paint(painter.emitFrame(prompt, geometry))).toEqual(before);
  expect(terminal.scrollback()).toEqual(native);
});

for (const { width, height } of [
  { width: 30, height: 10 },
  { width: 30, height: 6 },
  { width: 25, height: 8 },
]) {
  test(`a resize to ${width}x${height} with a panel open keeps the newest rows above it`, () => {
    const { painter, paint } = setup();
    const panel = ["heading", "choice 1", "choice 2", ...prompt];
    paint(painter.emitFrame(panel, popup));
    expect(painter.resizeFrame(panel, { ...popup, width, height })).toBeUndefined();
    const terminal = new ModelTerminal(height);
    const resized = { ...popup, width, height };
    terminal.feed(
      painter.beginSurface(history, width, height).bytes + painter.finishSurface(panel, resized),
    );
    const settled = history.slice(0, -(height - prompt.length));
    expect(terminal.visible()).toEqual([...history.slice(-(height - panel.length)), ...panel]);
    expect(terminal.scrollback()).toEqual(settled);
    expect(painter.parkedScreenRow()).toBe(terminal.cursorRow() + 1);
    terminal.feed(painter.emitFrame(prompt, { ...geometry, width, height }).bytes);
    expect(terminal.visible()).toEqual([...history.slice(-(height - prompt.length)), ...prompt]);
    expect(terminal.scrollback()).toEqual(settled);
  });
}

test("an append displaces only settled rows while a panel is up", () => {
  const { painter, paint } = setup();
  paint(painter.emitFrame(menu, popup));
  const updated = history.slice(-5).concat("arrived");
  expect(paint(painter.commitScrollback(["arrived"], menu, popup))).toEqual([
    ...updated.slice(-4),
    ...menu,
  ]);
  expect(paint(painter.emitFrame(prompt, geometry))).toEqual([...updated, ...prompt]);
});

test("an empty conversation does not acquire fictitious history from a menu", () => {
  const { painter, paint } = setup([]);
  paint(painter.emitFrame(menu, popup));
  expect(paint(painter.emitFrame(prompt, geometry))).toEqual([...prompt, ...Array(6).fill("")]);
});

test("resize with an overlay recovers only the resized window; a switch drops the loan", () => {
  const { painter, terminal, paint } = setup();
  paint(painter.emitFrame(menu, popup));
  expect(painter.resizeFrame(menu, popup)).toBeUndefined();
  const fresh = history.map((_, i) => `new ${i}`);
  terminal.feed(
    painter.beginSurface(fresh, 25, 8).bytes + painter.finishSurface(menu, { ...popup, width: 25 }),
  );
  expect(paint(painter.emitFrame(prompt, { ...geometry, width: 25 }))).toEqual([
    ...fresh.slice(-6),
    ...prompt,
  ]);
  paint(painter.emitFrame(menu, { ...popup, width: 25 }));
  terminal.feed(painter.paintScrollback(history, prompt, geometry, true).bytes);
  expect(terminal.visible()).toEqual([...history.slice(-6), ...prompt]);
});

test("a chunked panel paint keeps the reachable rows above the panel", () => {
  const { painter, terminal, paint } = setup();
  const prefix = painter.beginSurface(history, geometry.width, geometry.height, 1);
  expect(prefix.chunked).toBe(true);
  expect(prefix.bytes).not.toContain("\x1b[?7l");
  expect(prefix.bytes).toEndWith(history.join("\x1bE"));
  terminal.feed(prefix.bytes);
  const bytes = painter.finishSurface(menu, popup);
  expect(bytes.split("\r\n")).toHaveLength(geometry.height);
  expect(terminal.scrollback()).toEqual(history.slice(0, -geometry.height));
  expect(bytes.split("\x1b[?7l")).toHaveLength(2);
  expect(bytes).toContain(`\x1b[?7l${menu.join("\r\n")}\x1b[?7h`);
  expect(paint({ bytes })).toEqual([...history.slice(-4), ...menu]);
  expect(paint(painter.emitFrame(prompt, geometry))).toEqual([...history.slice(-6), ...prompt]);
});

for (const transient of [false, true]) {
  test(`a chunked surface scrolls only retained overflow (menu: ${transient})`, () => {
    const painter = new InlineRowPainter();
    const terminal = new ModelTerminal(12);
    const options = { width: 80, height: 12, caret: { row: 1, column: 2 } };
    const rows = Array.from({ length: 3000 }, (_, index) => `r${index}`);
    const frame = ["rule", "> draft", "line", "status"];
    painter.paintScrollback(rows, frame, options);
    const prefix = painter.beginSurface(rows, 80, 12, 16 * 1024);
    expect(prefix.chunked).toBe(true);
    terminal.feed(prefix.bytes);
    expect(terminal.scrollback()).toEqual(rows.slice(0, -12));
    const live = transient ? ["one", "two", ...frame] : frame;
    const caret = { row: live.length - 3, column: 2 };
    const footer = painter.finishSurface(live, { ...options, transient, caret });
    expect(footer).not.toContain("\x1b[3J");
    terminal.feed(footer);
    const frozen = rows.slice(0, -12 + frame.length);
    expect(terminal.scrollback()).toEqual(frozen);
    expect(terminal.visible().slice(-live.length)).toEqual(live);
    terminal.feed(painter.emitFrame(frame, options).bytes);
    expect(terminal.scrollback()).toEqual(frozen);
    expect(terminal.visible()).toEqual([...rows.slice(frozen.length), ...frame]);
    expect(terminal.cursorRow()).toBe(9);
  });
}

test("a sparse update jumps over stable rows but scrolls the newly appended row", () => {
  const painter = new InlineRowPainter();
  const terminal = new ModelTerminal(8);
  const rows = Array.from({ length: 8 }, (_, index) => `item ${index}`);
  const options = { width: 30, height: 8 };
  terminal.feed(painter.emitFrame(rows, options).bytes);
  const next = [...rows.with(0, "changed"), "new"];
  const update = painter.emitFrame(next, options);
  expect(update.bytes).toContain("\x1b[7B\r\n");
  expect(update.bytes.split("\r\n")).toHaveLength(2);
  terminal.feed(update.bytes);
  expect(terminal.scrollback()).toEqual(["changed"]);
  expect(terminal.visible()).toEqual(next.slice(1));
  expect(painter.parkedScreenRow()).toBe(terminal.cursorRow() + 1);

  const hiddenChange = next.with(0, "hidden").with(6, "visible");
  const sparse = painter.emitFrame(hiddenChange, options);
  expect(sparse.bytes).not.toContain("hidden");
  terminal.feed(sparse.bytes);
  expect(terminal.scrollback()).toEqual(["changed"]);
  expect(terminal.visible()).toEqual(hiddenChange.slice(1));
});

test("shrinking after a sparse update clears rows from the last actual write", () => {
  const painter = new InlineRowPainter();
  const terminal = new ModelTerminal(8);
  const rows = Array.from({ length: 8 }, (_, index) => `item ${index}`);
  terminal.feed(painter.emitFrame(rows, geometry).bytes);
  const next = rows.slice(0, 6).with(0, "first").with(3, "another");
  const update = painter.emitFrame(next, geometry);
  expect(update.bytes).toContain("\x1b[3B\r");
  terminal.feed(update.bytes);
  expect(terminal.scrollback()).toEqual([]);
  expect(terminal.visible()).toEqual([...next, "", ""]);
  expect(terminal.cursorRow()).toBe(0);
});

test("a short terminal can lend every reachable row without dropping a suggestion", () => {
  const terminal = new ModelTerminal(4);
  const painter = new InlineRowPainter();
  const small = { ...geometry, height: 4 };
  terminal.feed(painter.paintScrollback(history, prompt, small).bytes);
  terminal.feed(painter.emitFrame(menu, { ...popup, height: 4 }).bytes);
  expect(terminal.visible()).toEqual(menu);
  terminal.feed(painter.emitFrame(prompt, small).bytes);
  expect(terminal.visible()).toEqual([...history.slice(-2), ...prompt]);
});

test("a height cut retains the reachable suffix, a width cut never replays stale rows", () => {
  const before = { width: 30, height: 20, caret: { row: 2, column: 2 } };
  const frame = ["", "─".repeat(30), "> test", "status"];
  for (const width of [30, 22]) {
    const painter = new InlineRowPainter();
    painter.paintScrollback(history, frame, before);
    const next = { ...before, width, height: 12 };
    const narrow = ["", "─".repeat(width), "> test", "status"];
    const resize = painter.resizeFrame(narrow, next, "─");
    expect(resize).toBeDefined();
    const open = painter.emitFrame(["heading", ...narrow], { ...next, transient: true });
    const close = painter.emitFrame(narrow, next);
    expect(open.bytes + close.bytes).not.toContain("\x1b[3J");
    if (width === 30) expect(close.bytes).toContain("row 23");
    else expect(open.bytes + close.bytes).not.toContain("row ");
  }
});

test("a short reset keeps the previous owner's gap separate from actual history", () => {
  const { painter, terminal, paint } = setup();
  terminal.feed(painter.paintScrollback(["kept", "dropped"], prompt, geometry, true).bytes);
  const initial = terminal.visible();
  paint(painter.emitFrame(menu, popup));
  expect(paint(painter.emitFrame(prompt, geometry))).toEqual(initial);
  expect(paint(painter.commitScrollback(["next"], prompt, geometry))).toEqual([
    "kept",
    "dropped",
    "next",
    ...Array(3).fill(""),
    ...prompt,
  ]);
});

for (const kept of [22, 4]) {
  test(`a conversation cut to ${kept} rows regenerates them above the prompt and drops the rest from history`, () => {
    const { painter, terminal, paint } = setup();
    paint(painter.emitFrame(menu, popup));
    const retained = history.slice(0, kept);
    terminal.feed(painter.paintScrollback(retained, prompt, geometry, true).bytes);
    const shown = retained.slice(-6);
    const free = Array<string>(6 - shown.length).fill("");
    expect(terminal.visible()).toEqual([...shown, ...free, ...prompt]);
    expect(terminal.scrollback()).toEqual(retained.slice(0, -6));
    expect(paint(painter.emitFrame(["> edit", "status"], geometry))).toEqual([
      ...shown,
      ...free,
      "> edit",
      "status",
    ]);
    const next = paint(painter.commitScrollback(["question", "answer"], prompt, geometry));
    expect(next).toEqual([
      ...[...shown, "question", "answer"].slice(-6),
      ...free.slice(2),
      ...prompt,
    ]);
    expect([...terminal.scrollback(), ...next].join("\n")).not.toContain(`row ${kept}\n`);
  });
}
