import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { setPromptEditorMode, setPromptSearch } from "@/store/prompt/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewStatusBar } from "@/ui/chrome/status/string-view-status-bar.ts";

const originalColorLevel = chalk.level;
const initialAppState = appStore.getState();

beforeEach(() => {
  chalk.level = 3;
  registerAllProviders();
  appStore.setState(() => initialAppState);
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode: "yolo",
      multiProvider: false,
    },
  });
});

afterEach(() => {
  setPromptEditorMode(null);
  setPromptSearch(null);
  appStore.setState(() => initialAppState);
  chalk.level = originalColorLevel;
});

function statusRow(width = 100): string[] {
  return new StringViewStatusBar().render(width).map((row) => stripAnsi(row));
}

describe("the editor mode on the status row", () => {
  it("announces itself ahead of the permission chip on one row", () => {
    setPromptEditorMode("-- INSERT --");
    const rows = statusRow();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("-- INSERT -- ");
    expect(rows[0]?.indexOf("-- INSERT --")).toBeLessThan(rows[0]?.indexOf("yolo mode on") ?? 0);
  });

  it("spends no row of its own", () => {
    expect(statusRow()).toHaveLength(1);

    setPromptEditorMode("-- VISUAL LINE --");

    expect(statusRow()).toHaveLength(1);
  });

  it("leaves the row to the chip alone when no mode is announced", () => {
    const row = statusRow()[0] ?? "";

    expect(row).not.toContain("--");
    expect(row).toContain("shift+tab to cycle");
  });

  // The row would otherwise carry two pieces of live state plus a chord to learn,
  // and the clipping would pick which one is lost.
  it("gives up the cycle hint rather than letting the row clip", () => {
    setPromptEditorMode("-- INSERT --");

    expect(statusRow()[0]).not.toContain("shift+tab to cycle");
  });

  it("stands aside while a search owns the row", () => {
    setPromptEditorMode("-- INSERT --");
    setPromptSearch({ query: "deploy", failed: false, scope: "session" });

    const row = statusRow()[0] ?? "";

    expect(row).toContain("search prompts");
    expect(row).not.toContain("-- INSERT --");
  });
});
