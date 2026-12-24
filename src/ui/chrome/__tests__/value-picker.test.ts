import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import {
  renderPanelRowLine,
  renderPanelRowLines,
  valuesStack,
} from "@/ui/chrome/string-view-panel.ts";
import { pickerSlotWidth, renderPickerValue } from "@/ui/chrome/value-picker.ts";
import { Color } from "@/ui/theme/theme.ts";

const CONTENT_WIDTH = 76;
const COLUMN = 20;
const CHOICES = ["Auto", "Placeholder Channel A", "Off"] as const;
const originalColorLevel = chalk.level;

beforeAll(() => {
  chalk.level = 3;
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

const pickerRow = (value: string, selected: boolean, description?: string): string =>
  renderPanelRowLine(
    { label: "Channel", value, selected, choices: CHOICES, description },
    CONTENT_WIDTH,
    COLUMN,
  );

describe("a picker row", () => {
  it("marks the value between angle marks on the row with the cursor", () => {
    expect(stripAnsi(pickerRow("Auto", true))).toBe(`❯ Channel${" ".repeat(13)}‹ Auto ›`);
  });

  it("reads the value alone, at the same column, on a row without the cursor", () => {
    const row = stripAnsi(pickerRow("Auto", false));
    expect(row).toBe(`  Channel${" ".repeat(13)}Auto`);
    expect(row.indexOf("Auto")).toBe(stripAnsi(pickerRow("Auto", true)).indexOf("‹"));
  });

  it("draws the marks muted and the value in the cursor's accent", () => {
    const row = pickerRow("Auto", true);
    expect(row).toContain(renderTextWithStyles("‹ ", { color: Color.muted }));
    expect(row).toContain(renderTextWithStyles("Auto", { color: Color.panelAccent }));
    expect(row).toContain(renderTextWithStyles(" ›", { color: Color.muted }));
  });

  it("keeps a row without choices exactly as it was", () => {
    const plain = renderPanelRowLine(
      { label: "Channel", value: "Auto", selected: true },
      CONTENT_WIDTH,
      COLUMN,
    );
    expect(stripAnsi(plain)).toBe(`❯ Channel${" ".repeat(13)}Auto`);
  });
});

describe("a picker row's width", () => {
  it("holds the description at one column whichever choice shows and wherever the cursor is", () => {
    const columns = CHOICES.flatMap((choice) =>
      [true, false].map((selected) =>
        stripAnsi(pickerRow(choice, selected, "placeholder note")).indexOf("(placeholder note)"),
      ),
    );
    expect(new Set(columns).size).toBe(1);
  });

  it("reserves the widest choice with its marks", () => {
    expect(pickerSlotWidth(CHOICES)).toBe(stringWidth("‹ Placeholder Channel A ›"));
  });

  it("cuts a value wider than its room inside its marks, keeping the closing mark", () => {
    const drawn = stripAnsi(
      renderPickerValue({ value: "Placeholder", selected: true, color: Color.text }, 10),
    );
    expect(drawn).toBe("‹ Place… ›");
    expect(stringWidth(drawn)).toBe(10);
  });
});

/** Content width at which a 20-cell label column leaves exactly the 12 cells a value needs. */
const SWITCH_WIDTH = 2 + COLUMN + 12;

const rowLines = (value: string, selected: boolean, width: number): string[] =>
  renderPanelRowLines(
    { label: "Channel", value, selected, choices: CHOICES, description: "placeholder note" },
    width,
    COLUMN,
  ).map(stripAnsi);

describe("a list whose values do not fit beside their labels", () => {
  it("switches to stacking when fewer than 12 cells are left beside the label column", () => {
    expect(valuesStack(SWITCH_WIDTH, COLUMN)).toBe(false);
    expect(valuesStack(SWITCH_WIDTH - 1, COLUMN)).toBe(true);
  });

  it("keeps a row on one line at the switch width", () => {
    expect(rowLines("Auto", true, SWITCH_WIDTH)).toHaveLength(1);
  });

  it("puts the value under the label, two cells in, whole and with both marks", () => {
    const [head, value] = rowLines("Placeholder Channel A", true, SWITCH_WIDTH - 1);
    expect(head).toBe("❯ Channel");
    expect(value?.startsWith("    ‹ Placeholder Channel A ›")).toBe(true);
  });

  it("stacks a row without the cursor the same way, without marks", () => {
    const [head, value] = rowLines("Placeholder Channel A", false, SWITCH_WIDTH - 1);
    expect(head).toBe("  Channel");
    expect(value?.startsWith("    Placeholder Channel A")).toBe(true);
    expect(value).not.toContain("‹");
  });

  it("changes only the value line when a stacked value steps", () => {
    const before = rowLines("Auto", true, SWITCH_WIDTH - 1);
    const after = rowLines("Off", true, SWITCH_WIDTH - 1);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).not.toBe(before[1]);
    expect(after[1]?.indexOf("(placeholder note)")).toBe(before[1]?.indexOf("(placeholder note)"));
  });

  it("keeps every line inside the content width", () => {
    for (const width of [SWITCH_WIDTH - 1, 24, 16]) {
      for (const line of rowLines("Placeholder Channel A", true, width)) {
        expect(stringWidth(line)).toBeLessThanOrEqual(width);
      }
    }
  });
});
