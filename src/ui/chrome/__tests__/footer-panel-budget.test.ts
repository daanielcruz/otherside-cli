import { describe, expect, it, test } from "bun:test";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import {
  type FooterPanelSpec,
  footerPanelBodyBudget,
  footerPanelMaxRows,
  labelColumnWidth,
  renderFooterPanel,
  scrollBodyLines,
  scrollKeyAction,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";

const WIDTH = 80;

function spec(body: string[], maxRows: number): FooterPanelSpec {
  return {
    command: "/mcp",
    footerHints: [["Esc", "back"]],
    maxRows,
    body,
  };
}

describe("footer panel height budget", () => {
  it("emits the whole body when maxRows fits every line", () => {
    const body = Array.from({ length: 60 }, (_, row) => `detail row ${row}`);
    const rows = renderFooterPanel(spec(body, 100), WIDTH).map(stripAnsi);

    expect(rows.filter((row) => row.includes("detail row"))).toHaveLength(60);
    expect(rows.some((row) => row.includes("more"))).toBe(false);
  });

  it("keeps the frame inside its budget and says how much it held back", () => {
    const body = Array.from({ length: 60 }, (_, row) => `detail row ${row}`);
    const rows = renderFooterPanel(spec(body, 30), WIDTH).map(stripAnsi);

    expect(rows.length).toBeLessThanOrEqual(30);
    // The frame survives: its command bar and footer hint are still on screen.
    expect(rows.some((row) => row.includes("/mcp"))).toBe(true);
    expect(rows.some((row) => row.includes("back"))).toBe(true);
    const overflow = rows.find((row) => row.includes("more"));
    expect(overflow).toBeDefined();
    expect(overflow).toContain("↓");
  });

  it("still shows a line of body when the budget is far too small", () => {
    const rows = renderFooterPanel(spec(["a", "b", "c", "d"], 8), WIDTH).map(stripAnsi);

    expect(rows.some((row) => row.includes("a"))).toBe(true);
    expect(rows.some((row) => row.includes("more"))).toBe(true);
  });

  it("does not append a zero-count overflow marker for a single-line body on a short terminal", () => {
    const rows = renderFooterPanel(spec(["only line"], 8), WIDTH).map(stripAnsi);

    expect(rows.some((row) => row.includes("only line"))).toBe(true);
    expect(rows.some((row) => row.includes("more"))).toBe(false);
  });

  it("caps non-fullscreen panels to maxRows minus shell reserve and matches footerPanelBodyBudget", () => {
    const body = Array.from({ length: 20 }, (_, i) => `row ${i + 1}`);
    const frame: FooterPanelSpec = {
      command: "/config",
      title: "Settings",
      search: { query: "", placeholder: "Search…", focused: false },
      footerHints: [
        ["↑↓", "navigate"],
        ["Enter", "select"],
        ["Esc", "close"],
      ],
      maxRows: 16,
      body,
    };
    const maxAllowed = footerPanelMaxRows(frame, 16);
    expect(maxAllowed).toBe(9);
    const rendered = renderFooterPanel(frame, 60).map(stripAnsi);
    expect(rendered.length).toBeLessThanOrEqual(maxAllowed);
    expect(rendered.some((row) => row.includes("Settings"))).toBe(true);
    expect(footerPanelBodyBudget(frame, 16, 60)).toBeGreaterThanOrEqual(1);
  });

  it("drops spacerBeforeIndex before hiding the selected item on short budgets", () => {
    const items = ["Auto-memory", "file-1", "file-2", "file-3", "file-4"];
    const tight = windowedListBody({
      items,
      cursor: 1,
      budgetRows: 3,
      spacerBeforeIndex: 1,
      renderItem: (item, _i, selected) => [selected ? `> ${item}` : `  ${item}`],
    });
    const plain = tight.lines.map(stripAnsi);
    expect(plain.length).toBeLessThanOrEqual(3);
    expect(plain.some((l) => l.includes("> file-1"))).toBe(true);

    const roomy = windowedListBody({
      items,
      cursor: 1,
      budgetRows: 10,
      spacerBeforeIndex: 1,
      renderItem: (item, _i, selected) => [selected ? `> ${item}` : `  ${item}`],
    });
    expect(roomy.lines[1]).toBe("");
  });
});

describe("scrollBodyLines and scrollKeyAction", () => {
  const key = (name: string): KeyEventData => ({
    kind: "key",
    name,
    sequence: "",
    raw: "",
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    fn: false,
    isPasted: false,
  });

  it("returns lines unchanged when they fit the budget", () => {
    const result = scrollBodyLines({ lines: ["a", "b", "c"], offset: 5, budgetRows: 5 });
    expect(result).toEqual({
      lines: ["a", "b", "c"],
      offset: 0,
      maxOffset: 0,
      pageSize: 5,
      overflows: false,
    });
  });

  it("windows lines with top/bottom markers and steps by line, page, and edges", () => {
    const all = Array.from({ length: 20 }, (_, i) => `row-${i}`);
    const top = scrollBodyLines({ lines: all, offset: 0, budgetRows: 6 });
    expect(top.overflows).toBe(true);
    expect(top.pageSize).toBe(4);
    expect(top.maxOffset).toBe(16);
    expect(top.lines.length).toBeLessThanOrEqual(6);
    expect(top.lines.map(stripAnsi)).toContain("row-0");
    expect(top.lines.map(stripAnsi).some((l) => l.includes("↓ 16 more below"))).toBe(true);

    const nextDown = scrollKeyAction(key("down"), top);
    expect(nextDown).toBe(1);
    const nextPage = scrollKeyAction(key("pagedown"), top);
    expect(nextPage).toBe(4);
    const toEnd = scrollKeyAction(key("end"), top);
    expect(toEnd).toBe(16);
    expect(scrollKeyAction(key("down"), { ...top, pageOnly: true })).toBeUndefined();
    expect(scrollKeyAction(key("pagedown"), { ...top, pageOnly: true })).toBe(4);

    const bottom = scrollBodyLines({ lines: all, offset: toEnd!, budgetRows: 6 });
    expect(bottom.lines.length).toBeLessThanOrEqual(6);
    expect(bottom.lines.map(stripAnsi)).toContain("row-19");
    expect(bottom.lines.map(stripAnsi).some((l) => l.includes("↑ 16 more above"))).toBe(true);
    expect(bottom.lines.map(stripAnsi).some((l) => l.includes("more below"))).toBe(false);
  });
});

describe("a frame whose hints wrap", () => {
  const HINTS: [string, string][] = [
    ["↑↓", "navigate"],
    ["PgUp/PgDn", "page"],
    ["Enter", "open"],
    ["Space", "toggle"],
    ["/", "search"],
    ["Esc", "close"],
  ];

  function hintedSpec(rows: number): FooterPanelSpec {
    return {
      command: "/plugins",
      title: "Plugins",
      footerHints: HINTS,
      maxRows: rows,
      body: Array.from({ length: 40 }, (_, row) => `detail row ${row}`),
    };
  }

  test.each([120, 60, 40])("stays inside its budget at %i columns", (width) => {
    // The hints wrap onto more rows as the frame narrows, and a frame that counted
    // them as one would spend the shell's rows on its own body.
    const rows = renderFooterPanel(hintedSpec(24), width);
    expect(rows.length).toBeLessThanOrEqual(24);
  });

  test("gives the body back what the wrapping hints took, and no more", () => {
    // The rows have to come from somewhere: a narrower frame spends more of them
    // on hints, so the body gets fewer — while the frame's height does not move.
    const frames = [120, 60, 40].map((width) =>
      renderFooterPanel(hintedSpec(24), width).map(stripAnsi),
    );
    const heights = frames.map((frame) => frame.length);
    const bodies = frames.map((frame) => frame.filter((row) => row.includes("detail row")).length);

    expect(new Set(heights).size).toBe(1);
    expect(bodies[0]).toBeGreaterThan(bodies[1] ?? 0);
    expect(bodies[1]).toBeGreaterThan(bodies[2] ?? 0);
  });
});

describe("the column a list's values start at", () => {
  test("is the widest label plus a gap, so short lists sit tight", () => {
    expect(labelColumnWidth(["Provider", "Model"])).toBe(12);
    expect(labelColumnWidth(["Default permission mode", "Model"])).toBe(27);
  });

  test("counts what a label occupies on screen, not how many characters it has", () => {
    // A wide glyph takes two columns, and a column that counted it as one would
    // put the value a column early on exactly the row that set the width.
    expect(labelColumnWidth(["日本語"])).toBe(10);
  });

  test("is the gap alone when there is nothing to measure", () => {
    expect(labelColumnWidth([])).toBe(4);
  });
});
