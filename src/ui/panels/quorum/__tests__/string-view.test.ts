import { describe, expect, it } from "bun:test";
import type { QuorumRequest } from "@/engine/background/workflows/bundled/quorum-seats.ts";
import type { AvailableProviderModels } from "@/engine/model/facts/available-models.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { QuorumPanel } from "@/ui/panels/quorum/string-view.ts";

const WIDTH = 100;
const LISTING: AvailableProviderModels[] = [
  { provider: "anthropic", models: [{ id: "opus", display: "Opus" }] },
  { provider: "codex", models: [{ id: "astra", display: "Astra" }] },
  { provider: "zai", models: [{ id: "glm-main", display: "GLM Main" }] },
];
const LARGE_LISTING: AvailableProviderModels[] = [
  {
    provider: "anthropic",
    models: Array.from({ length: 50 }, (_, index) => ({
      id: `model-${index}`,
      display: `Model ${index} with a long display name for narrow terminals`,
    })),
  },
];
const context = {
  requestRender: () => {},
  pushFocus: () => {},
  popFocus: () => {},
  terminalRows: () => 40,
} as unknown as StringViewContext;

function key(name: string): KeyEventData {
  return { name, sequence: "" } as KeyEventData;
}

function setup(listing = LISTING, terminalRows = 40) {
  const answers: (QuorumRequest | null)[] = [];
  let closed = 0;
  const panel = new QuorumPanel(
    () => {
      closed++;
    },
    { prompt: "Which cache layer?", onDone: (request) => answers.push(request) },
    listing,
  );
  panel.mount({ ...context, terminalRows: () => terminalRows });
  const screen = () => panel.render(WIDTH).map(stripAnsi).join("\n");
  return { panel, answers, closed: () => closed, screen };
}

describe("quorum setup panel", () => {
  it("asks for the size first, showing each size's roles", () => {
    const { screen } = setup();
    const text = screen();
    expect(text).toContain("Quorum size");
    expect(text).toContain("“Which cache layer?”");
    expect(text).toContain("Proponent A · Critic");
    expect(text).toContain("Proponent A · Proponent B · Skeptic · Verifier · Chair");
  });

  it("starts with seats spread across providers and runs them as assigned", () => {
    const { panel, answers, closed, screen } = setup();
    panel.handleKey(key("return"));
    const text = screen();
    expect(text).toContain("Quorum · 3 seats");
    expect(text).toContain("Anthropic · Opus");
    expect(text).toContain("GLM Main");
    for (let step = 0; step < 3; step++) panel.handleKey(key("down"));
    panel.handleKey(key("return"));
    expect(answers).toEqual([
      {
        prompt: "Which cache layer?",
        size: 3,
        seats: [
          { role: "proponent-a", provider: "anthropic", model: "opus" },
          { role: "proponent-b", provider: "codex", model: "astra" },
          { role: "chair", provider: "zai", model: "glm-main" },
        ],
      },
    ]);
    expect(closed()).toBe(1);
  });

  it("changes a seat's model with the arrows or from the full list", () => {
    const { panel, answers } = setup();
    panel.handleKey(key("return"));
    panel.handleKey(key("right"));
    panel.handleKey(key("down"));
    panel.handleKey(key("return"));
    panel.handleKey(key("up"));
    panel.handleKey(key("return"));
    panel.handleKey(key("down"));
    panel.handleKey(key("down"));
    panel.handleKey(key("return"));
    expect(answers[0]?.seats.slice(0, 2)).toEqual([
      { role: "proponent-a", provider: "codex", model: "astra" },
      { role: "proponent-b", provider: "anthropic", model: "opus" },
    ]);
  });

  it.each([
    [120, 40],
    [100, 30],
    [80, 24],
    [60, 20],
  ])("bounds the model picker and tracks both ends at %ix%i", (width, terminalRows) => {
    const { panel } = setup(LARGE_LISTING, terminalRows);
    panel.handleKey(key("return"));
    panel.handleKey(key("return"));
    const lines = () => panel.render(width).map(stripAnsi);
    const top = lines();
    const visibleCount = top.filter((line) => line.includes("Anthropic · Model")).length;
    expect(visibleCount).toBeGreaterThan(0);
    expect(visibleCount).toBeLessThanOrEqual(10);
    if (terminalRows >= 30) expect(visibleCount).toBe(10);
    expect(top.every((line) => stringWidth(line) <= width)).toBe(true);
    expect(top.join("\n")).toContain("↓ more below");
    expect(top.join("\n")).not.toMatch(/↓ \d+ more below/);
    expect(top.length + 7).toBeLessThanOrEqual(terminalRows);
    expect(top.join("\n")).toContain("Model for Proponent A (1/50)");
    expect(top.join("\n")).toContain("❯ Anthropic · Model 0");
    panel.handleKey(key("pagedown"));
    expect(lines().join("\n")).toContain(`(${visibleCount + 1}/50)`);
    panel.handleKey(key("end"));
    const bottom = lines();
    expect(bottom.join("\n")).toContain("(50/50)");
    expect(bottom.join("\n")).toContain("❯ Anthropic · Model 49");
    expect(bottom.join("\n")).toContain("↑ more above");
    expect(bottom.filter((line) => line.includes("Anthropic · Model")).length).toBe(visibleCount);
    expect(bottom.length + 7).toBeLessThanOrEqual(terminalRows);
    panel.handleKey(key("home"));
    expect(lines().join("\n")).toContain("❯ Anthropic · Model 0");
  });

  it("keeps the current model visible while the picker shrinks and grows", () => {
    const { panel } = setup(LARGE_LISTING);
    let terminalRows = 40;
    panel.mount({ ...context, terminalRows: () => terminalRows });
    panel.handleKey(key("return"));
    panel.handleKey(key("return"));
    panel.handleKey(key("end"));
    for (const [width, rows] of [
      [120, 40],
      [60, 20],
      [100, 30],
      [80, 24],
      [120, 40],
    ] as const) {
      terminalRows = rows;
      const lines = panel.render(width).map(stripAnsi);
      expect(lines.length + 7).toBeLessThanOrEqual(terminalRows);
      expect(lines.filter((line) => line.includes("Anthropic · Model")).length).toBeLessThanOrEqual(
        10,
      );
      expect(lines.join("\n")).toContain("(50/50)");
      expect(lines.join("\n")).toContain("❯ Anthropic · Model 49");
      expect(lines.join("\n")).toContain("Esc to go back");
    }
  });

  it("warns when the chair shares a model with a debater", () => {
    const { panel, screen } = setup();
    panel.handleKey(key("return"));
    panel.handleKey(key("down"));
    panel.handleKey(key("down"));
    panel.handleKey(key("left"));
    expect(screen()).toContain("The Chair shares its model with Proponent B");
  });

  it("steps back on Esc and cancels from the first step", () => {
    const { panel, answers, closed, screen } = setup();
    panel.handleKey(key("return"));
    panel.handleKey(key("escape"));
    expect(screen()).toContain("Quorum size");
    expect(answers).toEqual([]);
    panel.handleKey(key("escape"));
    expect(answers).toEqual([null]);
    expect(closed()).toBe(1);
  });

  it("answers once even when something else closes it", () => {
    const { panel, answers } = setup();
    panel.unmount();
    panel.unmount();
    expect(answers).toEqual([null]);
  });
});
