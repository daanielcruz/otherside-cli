import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import {
  type ListPanelSpec,
  listPanelPageSize,
  renderFooterPanel,
  renderListPanel,
  renderPanelChoiceRowLines,
  renderPanelRowLine,
  renderPanelRowLines,
} from "@/ui/chrome/string-view-panel.ts";
import { Color, Glyph, getActiveThemeName, setActiveTheme } from "@/ui/theme/theme.ts";

const WIDTH = 80;
const MAX_ROWS = 40;
const originalColorLevel = chalk.level;
const originalTheme = getActiveThemeName();

beforeAll(() => {
  chalk.level = 3;
  setActiveTheme("dark");
});

afterAll(() => {
  chalk.level = originalColorLevel;
  setActiveTheme(originalTheme);
});

describe("renderFooterPanel", () => {
  it("draws a full-width command bar, a rule, the title, and joined hints", () => {
    const lines = renderFooterPanel(
      {
        command: "/theme",
        title: "Theme picker",
        footerHints: [
          ["↑↓", "preview"],
          ["Esc", "cancel"],
        ],
        body: ["  row one"],
        maxRows: MAX_ROWS,
      },
      WIDTH,
    );
    const plain = lines.map(stripAnsi);

    expect(stringWidth(lines[0]!)).toBe(WIDTH);
    expect(plain[0]).toContain("/theme");
    expect(plain[1]).toBe("");
    expect(plain[2]).toBe(Glyph.boxHLine.repeat(WIDTH));
    expect(plain.some((line) => line.includes("Theme picker"))).toBe(true);
    expect(plain.some((line) => line.trim() === "↑↓ preview · Esc cancel")).toBe(true);
    expect(
      lines.some((line) =>
        line.includes(
          renderTextWithStyles("↑↓ preview · Esc cancel", {
            color: Color.muted,
            italic: true,
          }),
        ),
      ),
    ).toBe(true);
    // A footer panel always ends on a trailing blank line.
    expect(plain.at(-1)).toBe("");
  });

  it("omits the command bar and opens on the rule when no command is given", () => {
    const plain = renderFooterPanel({ title: "Skills", maxRows: MAX_ROWS, body: [] }, WIDTH).map(
      stripAnsi,
    );
    expect(plain[0]).toBe(Glyph.boxHLine.repeat(WIDTH));
  });

  it("keeps the configured tab-to-search gap and one row below search", () => {
    const plain = renderFooterPanel(
      {
        tabs: [{ label: "Details" }, { label: "Config" }],
        activeTab: 1,
        tabCursor: null,
        searchMarginTop: 2,
        search: { query: "", placeholder: "Search settings…", focused: true },
        maxRows: MAX_ROWS,
        body: ["row"],
      },
      WIDTH,
    ).map(stripAnsi);

    const tabRow = plain.findIndex((line) => line.includes("Details") && line.includes("Config"));
    const searchTop = plain.findIndex((line) => line.includes(Glyph.boxTopLeft));
    const searchBottom = plain.findIndex((line) => line.includes(Glyph.boxBottomLeft));
    expect(searchTop - tabRow - 1).toBe(2);
    expect(plain[searchBottom + 1]).toBe("");
    expect(plain[searchBottom + 2]).toContain("row");
  });

  it("renders subtitles bold with a trailing gap unless search follows", () => {
    const withoutSearch = renderFooterPanel(
      {
        title: "Plugins",
        subtitle: "Manage marketplaces",
        flushTop: true,
        maxRows: MAX_ROWS,
        body: ["row"],
      },
      WIDTH,
    );
    const plain = withoutSearch.map(stripAnsi);
    const subtitleRow = plain.findIndex((line) => line.includes("Manage marketplaces"));
    expect(withoutSearch[subtitleRow]).toContain(
      renderTextWithStyles("Manage marketplaces", { bold: true }),
    );
    expect(plain[subtitleRow + 1]).toBe("");
    expect(plain[subtitleRow + 2]).toContain("row");

    const withSearch = renderFooterPanel(
      {
        title: "Plugins",
        subtitle: "Discover plugins",
        subtitleSuffix: " (1/9)",
        flushTop: true,
        search: { query: "", placeholder: "Search…", focused: false },
        maxRows: MAX_ROWS,
        body: ["row"],
      },
      WIDTH,
    );
    const withSearchPlain = withSearch.map(stripAnsi);
    const discoverRow = withSearchPlain.findIndex((line) => line.includes("Discover plugins"));
    expect(withSearch[discoverRow]).toContain(
      renderTextWithStyles(" (1/9)", { color: Color.muted }),
    );
    expect(withSearchPlain[discoverRow + 1]).toContain(Glyph.boxTopLeft);
  });

  it("distinguishes active, plain, and cursor-carrying tabs", () => {
    const base = {
      tabs: [{ label: "Details" }, { label: "Config" }],
      activeTab: 1,
      maxRows: MAX_ROWS,
      body: [],
    };
    const active = renderFooterPanel({ ...base, tabCursor: null }, WIDTH)[1]!;
    const cursor = renderFooterPanel({ ...base, tabCursor: 1 }, WIDTH)[1]!;

    expect(stripAnsi(active)).toContain(" Details ");
    expect(active).toContain(
      renderTextWithStyles(" Config ", { bold: true, backgroundColor: Color.inverseBg }),
    );
    expect(cursor).toContain(
      renderTextWithStyles(" Config ", {
        bold: true,
        backgroundColor: Color.panelAccent,
        color: Color.tabSelectedText,
      }),
    );
  });

  it("renders focus-model chips by header focus and keeps one column between chips", () => {
    const base = {
      title: "Config",
      tabs: [{ label: "Details" }, { label: "Config" }],
      activeTab: 1,
      maxRows: MAX_ROWS,
      body: [],
    };
    const headerRow = renderFooterPanel({ ...base, headerFocused: true }, WIDTH)[1]!;
    const contentRow = renderFooterPanel({ ...base, headerFocused: false }, WIDTH)[1]!;

    // Active chip: panel-accent background + inverse foreground while the header
    // holds focus; reverse-video while content does. Inactive chips stay plain.
    expect(headerRow).toContain(
      renderTextWithStyles(" Config ", {
        bold: true,
        backgroundColor: Color.panelAccent,
        color: Color.tabSelectedText,
      }),
    );
    expect(contentRow).toContain(renderTextWithStyles(" Config ", { bold: true, inverse: true }));
    for (const row of [headerRow, contentRow]) {
      // Title, a one-column margin, then self-padded chips one column apart.
      expect(stripAnsi(row)).toBe("  Config  Details   Config ");
    }
  });

  it("pins dark-theme SGR values for the selected tab, rule, title, and selected row", () => {
    const focused = renderFooterPanel(
      {
        title: "Settings",
        tabs: [{ label: "Details" }, { label: "Models" }],
        activeTab: 1,
        headerFocused: true,
        maxRows: MAX_ROWS,
        body: [],
      },
      WIDTH,
    );
    const unfocused = renderFooterPanel(
      {
        title: "Settings",
        tabs: [{ label: "Details" }, { label: "Models" }],
        activeTab: 1,
        headerFocused: false,
        maxRows: MAX_ROWS,
        body: [],
      },
      WIDTH,
    );

    // Default top rule is uncolored and default title is bold without a foreground override.
    expect(focused[0]).toBe(Glyph.boxHLine.repeat(WIDTH));
    expect(focused[1]).toContain("\x1b[1mSettings\x1b[22m");
    expect(focused[1]).not.toContain("\x1b[38;2;0;204;204m");

    // Focused active tab uses rgb(0,0,0) on rgb(177,185,249) bold; inactive stays plain.
    expect(focused[1]).toContain(
      "\x1b[48;2;177;185;249m\x1b[38;2;0;0;0m\x1b[1m Models \x1b[22m\x1b[39m\x1b[49m",
    );
    expect(focused[1]).toContain(" Details ");

    // Unfocused active tab switches to bold reverse-video.
    expect(unfocused[1]).toContain("\x1b[1m\x1b[7m Models \x1b[27m\x1b[22m");

    // Selected row marker and label share rgb(177,185,249) without bold on the label.
    const row = renderPanelRowLine(
      { label: "Auto-compact", value: "off", selected: true },
      WIDTH,
      20,
    );
    expect(row).toContain(`\x1b[38;2;177;185;249m${Glyph.chevron}\x1b[39m`);
    expect(row).toContain("\x1b[38;2;177;185;249mAuto-compact\x1b[39m");
    expect(row).not.toContain("\x1b[1mAuto-compact");
  });

  // Row-width law: a row wider than the frame breaks physically in the terminal
  // and desynchronizes the writer's row accounting, ghosting neighbouring rows.
  it("clips every emitted row to the frame width", () => {
    const narrow = 60;
    const lines = renderFooterPanel(
      {
        title: "Bash command",
        flushTop: true,
        footerHints: [
          ["↑↓", "select"],
          ["Enter", "confirm"],
          ["Esc", "cancel"],
          ["1-3", "quick"],
          ["Tab", "amend"],
        ],
        body: ["  1. Yes", "  2. Yes, and don't ask again for: while *", "  3. No"],
        maxRows: MAX_ROWS,
      },
      narrow,
    );
    for (const line of lines) {
      expect(stringWidth(stripAnsi(line))).toBeLessThanOrEqual(narrow);
    }
    // Hints that outgrow the frame wrap onto following rows instead of clipping.
    const plain = lines.map(stripAnsi);
    expect(plain.find((line) => line.includes("↑↓ select"))).toBeDefined();
    expect(plain.find((line) => line.includes("Tab amend"))).toBeDefined();
  });

  it("sets every row under the rule at the requested inset", () => {
    const lines = renderFooterPanel(
      {
        title: "Heading",
        paddingX: 0,
        footerHints: [["Esc", "to cancel"]],
        maxRows: MAX_ROWS,
        body: ["body row"],
      },
      WIDTH,
    );

    expect(lines.map(stripAnsi).slice(1)).toEqual([
      "Heading",
      "",
      "body row",
      "",
      "Esc to cancel",
      "",
    ]);
  });
});

describe("renderPanelRowLine", () => {
  it("pads the label to the column width and marks the selected row", () => {
    const line = stripAnsi(
      renderPanelRowLine({ label: "Auto", value: "Match terminal", selected: true }, WIDTH, 20),
    );
    expect(line.startsWith(Glyph.chevron)).toBe(true);
    // marker (2 cells) + 20-cell label column places the value at column 22.
    expect(line.indexOf("Match terminal")).toBe(22);
  });

  it("uses a blank gutter for an unselected, inactive row", () => {
    const line = stripAnsi(renderPanelRowLine({ label: "Auto" }, WIDTH, 20));
    expect(line.startsWith("  ")).toBe(true);
    expect(line.includes(Glyph.chevron)).toBe(false);
  });

  it("truncates an overlong value to the remaining width", () => {
    const line = stripAnsi(renderPanelRowLine({ label: "x", value: "y".repeat(200) }, 40, 10));
    expect(stringWidth(line)).toBeLessThanOrEqual(40);
    expect(line.endsWith("…")).toBe(true);
  });

  it("places a pre-styled label verbatim and pads by the plain label width", () => {
    const styled =
      renderTextWithStyles("A", { color: Color.success }) +
      renderTextWithStyles("B", { color: Color.muted });
    const line = renderPanelRowLine({ label: "AB", styledLabel: styled, value: "v" }, WIDTH, 10);
    expect(line).toContain(styled);
    const plain = stripAnsi(line);
    expect(plain.startsWith("  AB")).toBe(true);
    // marker (2 cells) + 10-cell label column places the value at column 12.
    expect(plain.indexOf("v")).toBe(12);
  });
});

describe("a row that opens a panel", () => {
  const dimMark = renderTextWithStyles(` ${Glyph.angleQuoteRight}`, { color: Color.muted });
  const valueRow = (width: number, selected = false) =>
    renderPanelRowLine(
      { label: "Theme", value: "Dark mode", opensPanel: true, selected },
      width,
      10,
    );

  it("trails its value with a dim mark, selected or not", () => {
    for (const selected of [false, true]) {
      const line = valueRow(WIDTH, selected);
      expect(stripAnsi(line).trimEnd().endsWith(`Dark mode ${Glyph.angleQuoteRight}`)).toBe(true);
      expect(line).toContain(dimMark);
    }
  });

  it("trails its label when it has no value", () => {
    const line = renderPanelRowLine({ label: "More...", opensPanel: true }, WIDTH, 10);
    expect(stripAnsi(line).trimEnd()).toBe(`  More... ${Glyph.angleQuoteRight}`);
  });

  it("drops the mark first when the value and mark do not fit", () => {
    // marker (2) + 10-cell label column leaves the value 10 cells at width 22.
    const line = valueRow(22);
    expect(stripAnsi(line).slice(12)).toBe("Dark mode…");
    expect(line).toContain(renderTextWithStyles("…", { color: Color.muted }));
  });

  it("cuts the value itself once the mark is gone", () => {
    expect(stripAnsi(valueRow(20)).slice(12)).toBe("Dark mo…");
    expect(stripAnsi(valueRow(21)).slice(12)).toBe("Dark mod…");
  });

  it("keeps the mark with the value when the value stacks under its label", () => {
    const lines = renderPanelRowLines(
      { label: "Language", value: "Default", opensPanel: true },
      20,
      10,
    ).map((line) => stripAnsi(line).trimEnd());
    expect(lines).toEqual(["  Language", `    Default ${Glyph.angleQuoteRight}`]);
  });

  it("leaves a row that does not open a panel unmarked", () => {
    const line = stripAnsi(renderPanelRowLine({ label: "Theme", value: "Dark mode" }, WIDTH, 10));
    expect(line.includes(Glyph.angleQuoteRight)).toBe(false);
  });
});

describe("renderListPanel", () => {
  const base: Omit<ListPanelSpec, "items" | "cursor"> = {
    title: "List",
    maxRows: 16,
  };

  it("shows overflow indicators when the list exceeds the window", () => {
    const items = Array.from({ length: 40 }, (_, index) => ({
      id: String(index),
      label: `item ${index}`,
    }));
    const plain = renderListPanel({ ...base, items, cursor: 20 }, WIDTH).map(stripAnsi);
    expect(plain.some((line) => line.includes("more above"))).toBe(true);
    expect(plain.some((line) => line.includes("more below"))).toBe(true);
    // The selected item carries the chevron marker.
    expect(plain.some((line) => line.includes(`${Glyph.chevron}item 20`))).toBe(true);
  });

  it("renders the empty label with no rows", () => {
    const plain = renderListPanel(
      { ...base, items: [], cursor: 0, emptyLabel: "Nothing here." },
      WIDTH,
    ).map(stripAnsi);
    expect(plain.some((line) => line.includes("Nothing here."))).toBe(true);
  });

  it.each([
    [120, 40],
    [100, 30],
    [80, 24],
    [60, 20],
  ])("fits the selected row and suffix inside a %ix%i terminal", (width, terminalRows) => {
    const spec: ListPanelSpec = {
      command: "/list",
      title: "Choose a seat",
      subtitle: "A question long enough to extend beyond the narrow terminal width".repeat(2),
      items: Array.from({ length: 6 }, (_, index) => ({
        id: String(index),
        label: `Seat ${index}`,
      })),
      cursor: 4,
      maxRows: terminalRows,
      bodySuffix: ["", "The selected seat's duty", "A warning about the selected model"],
      footerHints: [
        ["↑/↓", "to choose a seat"],
        ["←/→", "to change its model"],
        ["Enter", "to list models or start"],
        ["Esc", "to go back"],
      ],
    };
    const lines = renderListPanel(spec, width).map(stripAnsi);
    expect(lines.length + 7).toBeLessThanOrEqual(terminalRows);
    expect(lines.some((line) => line.includes("Choose a seat"))).toBe(true);
    expect(lines.some((line) => line.includes(`${Glyph.chevron}Seat 4`))).toBe(true);
    expect(lines.some((line) => line.includes("A warning about the selected model"))).toBe(true);
    expect(lines.some((line) => line.includes("Esc to go back"))).toBe(true);
    expect(lines.every((line) => stringWidth(line) <= width)).toBe(true);
  });

  it("charges wrapped hints to the same budget used for page navigation", () => {
    const spec: ListPanelSpec = {
      command: "/list",
      title: "Choose",
      items: Array.from({ length: 40 }, (_, index) => ({
        id: String(index),
        label: `item ${index}`,
      })),
      cursor: 20,
      maxRows: 24,
      footerHints: [
        ["↑/↓", "to choose a seat"],
        ["←/→", "to change its model"],
        ["Enter", "to list models or start"],
        ["Esc", "to go back"],
      ],
    };
    const lines = renderListPanel(spec, 60).map(stripAnsi);
    expect(lines.length + 7).toBeLessThanOrEqual(spec.maxRows);
    expect(listPanelPageSize(spec, 60)).toBe(lines.filter((line) => /item \d+/.test(line)).length);
    expect(listPanelPageSize(spec, 60)).toBeLessThan(listPanelPageSize(spec, 120));
  });

  it("reserves the prompt and status rows from a searchable command panel", () => {
    const items = Array.from({ length: 100 }, (_, index) => ({
      id: String(index),
      label: `session ${index}`,
    }));
    const terminalRows = 34;
    const panel = renderListPanel(
      {
        command: "/resume",
        title: "Resume session",
        items,
        cursor: 50,
        maxRows: terminalRows,
        search: { query: "", placeholder: "Search…", focused: true },
        footerHints: [["Enter", "resume"]],
      },
      WIDTH,
    ).map(stripAnsi);
    expect(panel.length + 7).toBeLessThanOrEqual(terminalRows);
    expect(panel.some((line) => line.includes(`${Glyph.chevron}session 50`))).toBe(true);
  });
});

describe("renderPanelChoiceRowLines", () => {
  it("points at the selected row in the accent with its number dim", () => {
    const [row] = renderPanelChoiceRowLines({ key: "1", label: "Alpha", selected: true }, WIDTH);

    expect(stripAnsi(row ?? "")).toBe(`${Glyph.chevron}1. Alpha`);
    expect(row).toContain(renderTextWithStyles(Glyph.chevron, { color: Color.panelAccent }));
    expect(row).toContain(renderTextWithStyles("1.", { color: Color.muted }));
    expect(row).toContain(renderTextWithStyles("Alpha", { color: Color.panelAccent }));
  });

  it("keeps an unselected label in the text color", () => {
    const [row] = renderPanelChoiceRowLines({ key: "2", label: "Beta", selected: false }, WIDTH);

    expect(stripAnsi(row ?? "")).toBe("  2. Beta");
    expect(row).toContain(renderTextWithStyles("Beta", { color: Color.text }));
  });

  it("wraps a long label under its own first column", () => {
    const rows = renderPanelChoiceRowLines(
      { key: "3", label: "alpha beta gamma delta epsilon", selected: false },
      20,
    ).map((row) => stripAnsi(row).trimEnd());

    expect(rows).toEqual(["  3. alpha beta", "     gamma delta", "     epsilon"]);
  });
});

describe("footer hint style", () => {
  it("sets hints upright when the panel asks for it", () => {
    const lines = renderFooterPanel(
      {
        title: "Title",
        maxRows: MAX_ROWS,
        body: ["body"],
        footerHints: [["Esc", "to cancel"]],
        footerItalic: false,
      },
      WIDTH,
    );
    const hintRow = lines.find((line) => stripAnsi(line).includes("Esc to cancel"));

    expect(hintRow).toContain(renderTextWithStyles("Esc to cancel", { color: Color.muted }));
  });
});
