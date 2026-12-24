import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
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
  appStore.setState(() => initialAppState);
  chalk.level = originalColorLevel;
});

function modeRow(): string {
  return stripAnsi(new StringViewStatusBar().render(100)[0] ?? "");
}

describe("the mode row's trailing hint", () => {
  it("reminds about mode cycling", () => {
    expect(modeRow()).toContain("shift+tab to cycle");
    expect(modeRow()).not.toContain("ctrl+t");
  });

  // With the cursor on the agent rows the left side names what the keys do
  // there, replacing the permission chip until focus returns to the prompt.
  it("names the row keys while the agents panel holds the cursor", () => {
    dispatch({ type: "view/setPanelFocused", focused: true });
    expect(modeRow()).toContain("Enter to view · x to stop");
    expect(modeRow()).not.toContain("shift+tab to cycle");

    dispatch({ type: "view/setPanelFocused", focused: false });
    expect(modeRow()).toContain("shift+tab to cycle");
  });
});
