import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { ImportHarness } from "@/engine/import/__tests__/store-fixture.ts";
import { createImportHarness } from "@/engine/import/__tests__/store-fixture.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { createImportPanel } from "../string-view.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");
const STORE_DIR_ENV = "CLAUDE_CONFIG_DIR";

let harness: ImportHarness;
let previousStoreDir: string | undefined;

beforeEach(() => {
  harness = createImportHarness(NOW);
  previousStoreDir = process.env[STORE_DIR_ENV];
  process.env[STORE_DIR_ENV] = harness.fixture.storeRoot;
});

afterEach(() => {
  if (previousStoreDir === undefined) delete process.env[STORE_DIR_ENV];
  else process.env[STORE_DIR_ENV] = previousStoreDir;
  harness.dispose();
});

function key(name: string): KeyEventData {
  return { name, sequence: "", ctrl: false, meta: false, shift: false } as KeyEventData;
}

async function openPanel(terminalRows: number) {
  const panel = createImportPanel(() => {});
  panel.mount?.({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    terminalRows: () => terminalRows,
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (stripAnsi(panel.render(60).join("\n")).includes("Enter preview")) break;
    await Bun.sleep(20);
  }
  return panel;
}

describe("import panel", () => {
  it("fits a short terminal and keeps the selected project in view", async () => {
    const rows = 16;
    const panel = await openPanel(rows);
    for (let step = 0; step < 6; step += 1) panel.handleKey(key("down"));
    const frame = panel.render(60).map(stripAnsi);
    expect(frame.length).toBeLessThanOrEqual(rows);
    expect(frame.some((line) => line.startsWith("  ❯ "))).toBe(true);
    expect(frame.some((line) => line.includes("more above"))).toBe(true);
  });

  it("scrolls a preview within the frame and ends on its last line", async () => {
    const rows = 20;
    const panel = await openPanel(rows);
    panel.handleKey(key("return"));
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (stripAnsi(panel.render(60).join("\n")).includes("Will be imported")) break;
      await Bun.sleep(20);
    }
    expect(panel.render(60).length).toBeLessThanOrEqual(rows);
    for (let step = 0; step < 80; step += 1) panel.handleKey(key("down"));
    const frame = panel.render(60).map(stripAnsi).join("\n");
    expect(frame).toContain("Undo removes exactly");
    expect(frame).not.toContain("more");
  });
});
