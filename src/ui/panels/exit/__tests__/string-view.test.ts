import { describe, expect, it } from "bun:test";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { ExitItem } from "@/ui/panels/exit/items.ts";
import { createExitPanel, type ExitChoice } from "@/ui/panels/exit/string-view.ts";

const key = (name: string, ctrl = false): KeyEventData => ({
  kind: "key",
  fn: false,
  name,
  ctrl,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: name.length === 1 && !ctrl ? name : undefined,
  raw: undefined,
  isPasted: false,
});

const SHELL: ExitItem = { label: "shell", detail: "sleep 300" };

function openPanel(items: readonly ExitItem[] = [SHELL], terminalRows = 40) {
  const answers: ExitChoice[] = [];
  let closed = 0;
  const panel = createExitPanel(() => closed++, {
    items,
    onDone: (choice) => answers.push(choice),
  });
  panel.mount?.({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => terminalRows,
  });
  const shown = () => panel.render(80).map((line) => stripAnsi(line).trimEnd());
  return { panel, answers, shown, closedCount: () => closed };
}

describe("exit confirmation panel", () => {
  it("lists what will stop under its title, then the two choices and the guide", () => {
    const { shown } = openPanel();

    expect(shown().slice(1)).toEqual([
      "  Background work is running",
      "  The following will stop when you exit:",
      "",
      "  shell · sleep 300",
      "",
      "  ❯ 1. Exit and stop tasks",
      "    2. Stay",
      "",
      "  Enter to confirm · Esc to cancel",
      "",
    ]);
  });

  it("shows the label alone when an item has no detail", () => {
    const { shown } = openPanel([{ label: "subagent", detail: "" }]);

    expect(shown()).toContain("  subagent");
  });

  it("counts the items a short terminal has no room for", () => {
    const items = Array.from({ length: 30 }, (_, index) => ({
      label: "shell",
      detail: `sleep ${index}`,
    }));
    const { shown } = openPanel(items, 20);

    const rows = shown();
    const listed = rows.filter((row) => row.startsWith("  shell · ")).length;
    expect(listed).toBeGreaterThan(0);
    expect(rows).toContain(`  … +${30 - listed} items`);
    expect(rows).toContain("  ❯ 1. Exit and stop tasks");
  });

  it("leaves on Enter, since Exit is the row it opens on", () => {
    const { panel, answers, closedCount } = openPanel();

    panel.handleKey(key("return"));

    expect(answers).toEqual(["exit"]);
    expect(closedCount()).toBe(1);
  });

  it("stays on the Stay row, on its digit, and on Esc", () => {
    const viaRow = openPanel();
    viaRow.panel.handleKey(key("down"));
    viaRow.panel.handleKey(key("return"));
    const viaDigit = openPanel();
    viaDigit.panel.handleKey(key("2"));
    const viaEscape = openPanel();
    viaEscape.panel.handleKey(key("escape"));

    for (const opened of [viaRow, viaDigit, viaEscape]) {
      expect(opened.answers).toEqual(["stay"]);
      expect(opened.closedCount()).toBe(1);
    }
  });

  it("leaves on a second Ctrl+C or Ctrl+D, naming the key after the first", () => {
    for (const name of ["c", "d"]) {
      const { panel, answers, shown } = openPanel();

      panel.handleKey(key(name, true));
      expect(answers).toEqual([]);
      expect(shown()).toContain(`  Press Ctrl-${name.toUpperCase()} again to exit`);

      panel.handleKey(key(name, true));
      expect(answers).toEqual(["exit"]);
    }
  });

  it("answers Stay once when it is closed from outside", () => {
    const { panel, answers } = openPanel();

    panel.unmount?.();
    panel.unmount?.();

    expect(answers).toEqual(["stay"]);
  });
});
