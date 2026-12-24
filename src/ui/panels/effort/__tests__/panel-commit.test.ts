import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setEffortFeedback, ultracodeFeedback } from "@/commands/handlers/effort.ts";
import { effortLevelsForModel } from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { loadConfigSync, updateConfig } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import { createEffortPanel } from "@/ui/panels/effort/string-view.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

registerAllProviders();

const ctx: StringViewContext = {
  requestRender: () => {},
  pushFocus: () => {},
  popFocus: () => {},
};
const fullRoute: ProviderModelRoute = { provider: "anthropic", model: "claude-opus-5-5" };
let base: string;
let savedConfigDir: string | undefined;
let commits: { command: string; feedback: string }[];
let closed: number;
const originalCommit = recordPanelCommitRef.current;

function seedBroker(
  effort: EffortLevel | null,
  ultracode = false,
  route: ProviderModelRoute = fullRoute,
): void {
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: {
      ...route,
      effort,
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
      ultracode,
    },
  });
}

function key(name: string, patch: Partial<KeyEventData> = {}): KeyEventData {
  return {
    kind: "key",
    name,
    sequence: name,
    raw: name,
    fn: false,
    ctrl: false,
    meta: false,
    shift: false,
    option: false,
    super: false,
    isPasted: false,
    ...patch,
  };
}

function panel(): StringViewPanel {
  const view = createEffortPanel(() => {
    closed += 1;
  });
  view.mount?.(ctx);
  return view;
}

function body(view: StringViewPanel, width = 100): string[] {
  const rows = view.render(width).map((line) => stripAnsi(line).trimEnd());
  const title = rows.findIndex((line) => line.trim() === "Effort");
  return rows.slice(title + 1, -1);
}

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "effort-commit-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
  await updateConfig((config) => {
    config.enableWorkflows = true;
    config.effortLevel = "medium";
    config.ultracodeEffort = "high";
  });
  closed = 0;
  commits = [];
  recordPanelCommitRef.current = (command, feedback) => {
    commits.push({ command, feedback });
  };
  seedBroker("high");
});

afterEach(() => {
  recordPanelCommitRef.current = originalCommit;
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

describe("effort panel commits", () => {
  it("saves an effort default and records feedback on Enter", () => {
    const view = panel();
    view.handleKey?.(key("left"));
    view.handleKey?.(key("return"));
    expect(readStringViewBrokerState().effort).toBe("medium");
    expect(loadConfigSync().effortLevel).toBe("medium");
    expect(commits).toEqual([{ command: "effort", feedback: setEffortFeedback("medium") }]);
    expect(closed).toBe(1);
  });

  it("stays silent when the selection matches the current level", () => {
    panel().handleKey?.(key("return"));
    expect(commits).toEqual([]);
  });

  it("applies s to the session without replacing the effort default", () => {
    const view = panel();
    view.handleKey?.(key("right"));
    view.handleKey?.(key("s"));
    expect(readStringViewBrokerState().effort).toBe("xhigh");
    expect(loadConfigSync().effortLevel).toBe("medium");
    expect(commits).toEqual([{ command: "effort", feedback: setEffortFeedback("xhigh", false) }]);
  });

  it("previews Tab without changing broker state or settings and Escape cancels", () => {
    const before = loadConfigSync();
    const view = panel();
    view.handleKey?.(key("tab"));
    view.handleKey?.(key("left"));
    expect(readStringViewBrokerState().ultracode).toBe(false);
    expect(body(view).join("\n")).toContain("Ultracode  on");
    view.handleKey?.(key("escape"));
    expect(loadConfigSync()).toEqual(before);
    expect(readStringViewBrokerState().effort).toBe("high");
    expect(commits).toEqual([]);
    expect(closed).toBe(1);
  });

  it("saves the chosen ultracode effort but never a session-mode default", () => {
    const view = panel();
    view.handleKey?.(key("tab"));
    view.handleKey?.(key("right"));
    view.handleKey?.(key("return"));
    expect(readStringViewBrokerState()).toMatchObject({ effort: "xhigh", ultracode: true });
    expect(loadConfigSync()).toMatchObject({ effortLevel: "medium", ultracodeEffort: "xhigh" });
    expect(loadConfigSync().ultracode).not.toBe(true);
    expect(closed).toBe(1);
  });

  it("records mode feedback when Tab enables ultracode at the current effort", () => {
    const view = panel();
    view.handleKey?.(key("tab"));
    view.handleKey?.(key("return"));
    expect(commits).toEqual([{ command: "effort", feedback: ultracodeFeedback(true, "high") }]);
  });

  it("saves the ultracode effort even for a session-only confirmation", () => {
    const view = panel();
    view.handleKey?.(key("tab"));
    view.handleKey?.(key("left"));
    view.handleKey?.(key("s"));
    expect(loadConfigSync().ultracodeEffort).toBe("medium");
    expect(loadConfigSync().effortLevel).toBe("medium");
    expect(loadConfigSync().ultracode).not.toBe(true);
  });

  it("turns the mode off without losing the highlighted effort", () => {
    seedBroker("xhigh", true);
    const view = panel();
    view.handleKey?.(key("tab"));
    view.handleKey?.(key("return"));
    expect(readStringViewBrokerState()).toMatchObject({ effort: "xhigh", ultracode: false });
    expect(loadConfigSync().effortLevel).toBe("xhigh");
  });

  it("ignores vertical arrows, modified s and pasted input", () => {
    const view = panel();
    const before = body(view);
    for (const input of [
      key("up"),
      key("down"),
      key("s", { ctrl: true }),
      key("s", { meta: true }),
      key("s", { isPasted: true }),
    ]) {
      view.handleKey?.(input);
    }
    expect(body(view)).toEqual(before);
    expect(closed).toBe(0);
  });
});

describe("effort panel layout", () => {
  it("renders the five-level slider and a separate mode switch", () => {
    expect(body(panel())).toEqual([
      "",
      "                   Faster                             Smarter",
      "                   ────────────────────▲─────────────────────      Ultracode  off",
      "                   low     medium     high     xhigh      max      Tab to toggle",
      "",
      "",
      "  ←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel",
    ]);
  });

  it("stacks the mode switch and wraps the footer on a narrow terminal", () => {
    const view = panel();
    view.handleKey?.(key("tab"));
    expect(body(view, 58)).toEqual([
      "",
      "        Faster                             Smarter",
      "        ────────────────────▲─────────────────────",
      "        low     medium     high     xhigh      max",
      "        Ultracode: dynamic workflows on every task",
      "",
      "                      Ultracode  on",
      "                      Tab to toggle",
      "",
      "  ←/→ to adjust · Enter to confirm · s for this session",
      "  only · Esc to cancel",
    ]);
  });

  it("keeps the marker and mode across a resize", () => {
    const view = panel();
    view.handleKey?.(key("right"));
    view.handleKey?.(key("tab"));
    const wide = body(view);
    expect(body(view, 58).join("\n")).toContain("Ultracode  on");
    expect(body(view)).toEqual(wide);
  });

  it("centers the wrapped max warning", () => {
    seedBroker("max");
    expect(
      body(panel(), 58).filter(
        (line) => line.includes("May use") || line.includes("times or") || line.includes("tasks."),
      ),
    ).toEqual([
      "   May use excessive tokens resulting in long response",
      "   times or overthinking. Use sparingly for the hardest",
      "   tasks.",
    ]);
  });

  it.each([
    { provider: "antigravity", model: "gemini-4-carbon" },
    { provider: "deepseek", model: "deepseek-v4-pro" },
    { provider: "anthropic", model: "claude-opus-4-6" },
    { provider: "codex", model: "gpt-6.1-terra" },
  ] satisfies ProviderModelRoute[])("shows only the catalog levels for $provider/$model", (route) => {
    const levels = effortLevelsForModel(route);
    seedBroker(levels[0] ?? null, false, route);
    const view = panel();
    const labels = body(view)
      .find((line) => line.includes("Tab to toggle"))
      ?.split("Tab to toggle")[0];
    expect(labels?.trim().split(/\s+/)).toEqual(levels);
    for (let index = 0; index < levels.length + 2; index += 1) view.handleKey?.(key("right"));
    const rows = body(view);
    const track = rows.find((line) => line.includes("▲"));
    expect(track).toBeDefined();
    expect(track?.indexOf("▲")).toBeLessThan(labels?.trimEnd().length ?? 0);
  });

  it("offers only the mode switch for an effort-less model", () => {
    seedBroker(null, false, { provider: "kimi", model: "kimi-for-coding" });
    const view = panel();
    expect(body(view).join("\n")).not.toMatch(/Faster|low|medium|high|max|▲/);
    view.handleKey?.(key("tab"));
    view.handleKey?.(key("return"));
    expect(readStringViewBrokerState()).toMatchObject({ effort: null, ultracode: true });
    expect(loadConfigSync().ultracode).not.toBe(true);
    expect(loadConfigSync().ultracodeEffort).toBe("high");
  });

  it("does not offer or toggle ultracode when workflows are disabled", async () => {
    await updateConfig((config) => {
      config.enableWorkflows = false;
    });
    const view = panel();
    const before = body(view);
    expect(before.join("\n")).not.toContain("Ultracode");
    view.handleKey?.(key("tab"));
    expect(body(view)).toEqual(before);
  });
});
