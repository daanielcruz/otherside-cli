import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as deviceListingModule from "@/engine/voice/conversation/device-listing.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { NOTIFICATION_CHANNELS } from "@/kernel/config/notification-channels.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { type BrokerState, getProcessBroker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { steppedTerminalConfig } from "../row-actions.ts";
import { NOTIFICATION_CHANNEL_LABEL, terminalRows } from "../rows.ts";
import { createConfigPanel } from "../string-view.ts";

const WIDTH = 100;
const SESSION: BrokerState = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: "high",
  fastMode: false,
  permissionMode: "default",
  multiProvider: false,
};

const key = (name: string, sequence?: string): KeyEventData => ({
  kind: "key",
  name,
  fn: false,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence,
  raw: undefined,
  isPasted: false,
});

let root: string;
let configDir: string;
let savedConfigDir: string | undefined;
let savedPolicyDir: string | undefined;
let initialAppState = appStore.getState();
/** The panels these tests open never ask this machine's audio system for its devices. */
let deviceListing: ReturnType<typeof spyOn<typeof deviceListingModule, "listConversationDevices">>;

beforeEach(() => {
  deviceListing = spyOn(deviceListingModule, "listConversationDevices").mockResolvedValue(null);
  initialAppState = appStore.getState();
  getProcessBroker()?.release();
  root = mkdtempSync(join(tmpdir(), "otherside-value-picker-"));
  configDir = join(root, "config");
  mkdirSync(configDir);
  mkdirSync(join(root, "policy"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  savedPolicyDir = process.env.OTHERSIDE_POLICY_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  process.env.OTHERSIDE_POLICY_DIR = join(root, "policy");
  dispatch({ type: "engine/setSlice", key: "broker", value: SESSION });
});

afterEach(async () => {
  await settingsWritten();
  deviceListing.mockRestore();
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (savedPolicyDir === undefined) delete process.env.OTHERSIDE_POLICY_DIR;
  else process.env.OTHERSIDE_POLICY_DIR = savedPolicyDir;
  removeScratch(root);
  appStore.setState(() => initialAppState);
});

function settingsWritten(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function saved(field: string): unknown {
  const path = join(configDir, "settings.json");
  if (!existsSync(path)) return undefined;
  return (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)[field];
}

/** The panel on the tab that lists `label`, the list focused and the cursor on that row. */
function panelOn(label: string): StringViewPanel {
  let panel = createConfigPanel(() => {});
  for (const initialTab of ["models", "behaviour", "voice", "terminal"]) {
    panel = createConfigPanel(() => {}, { initialTab });
    panel.mount?.({
      requestRender: () => {},
      pushFocus: () => {},
      popFocus: () => {},
      terminalRows: () => 60,
    });
    panel.handleKey(key("return"));
    for (let guard = 0; guard < 60 && !cursorRow(panel).includes(label); guard++) {
      panel.handleKey(key("down"));
    }
    if (cursorRow(panel).includes(label)) break;
  }
  expect(cursorRow(panel)).toContain(label);
  return panel;
}

/** The list row with the cursor; the command bar above the rule carries a chevron too. */
function cursorRow(panel: StringViewPanel, width = WIDTH): string {
  const rows = panel.render(width).map(stripAnsi);
  return rows.find((line) => line.startsWith("  ❯ ")) ?? "";
}

function rowLabelled(panel: StringViewPanel, label: string): string {
  return stripAnsi(panel.render(WIDTH).find((line) => stripAnsi(line).includes(label)) ?? "");
}

describe("the notification channel row", () => {
  it("names the row and every channel as the target's settings list does", () => {
    expect(Object.values(NOTIFICATION_CHANNEL_LABEL)).toEqual([
      "Auto",
      "iTerm2 (OSC 9)",
      "Terminal Bell (\\a)",
      "iTerm2 w/ Bell",
      "Kitty (OSC 99)",
      "Ghostty (OSC 777)",
      "Disabled",
    ]);
    expect(cursorRow(panelOn("Local notifications"))).toContain("‹ Auto ›");
  });

  it("sits last on the Terminal tab, below the editor mode row", () => {
    const labels = terminalRows(DEFAULT_CONFIG).map((row) => row.label);
    expect(labels.slice(-2)).toEqual(["Editor mode", "Local notifications"]);
  });

  it("offers every channel, in the order the setting holds them", () => {
    const row = terminalRows(DEFAULT_CONFIG).find(
      (candidate) => candidate.id === "notificationChannel",
    );
    expect(row?.value).toBe("Auto");
    expect(row?.choices).toEqual(NOTIFICATION_CHANNELS.map((c) => NOTIFICATION_CHANNEL_LABEL[c]));
  });

  it("marks its value on the row with the cursor and not once the cursor leaves it", () => {
    const panel = panelOn("Local notifications");
    expect(cursorRow(panel)).toContain("‹ Auto ›");
    panel.handleKey(key("up"));
    expect(rowLabelled(panel, "Local notifications")).not.toContain("‹");
    expect(rowLabelled(panel, "Local notifications")).toContain("Auto");
  });

  it("steps right twice and left once, saving each step at once", async () => {
    const panel = panelOn("Local notifications");
    panel.handleKey(key("right"));
    expect(cursorRow(panel)).toContain("‹ iTerm2 (OSC 9) ›");
    panel.handleKey(key("right"));
    expect(cursorRow(panel)).toContain("‹ Terminal Bell (\\a) ›");
    panel.handleKey(key("left"));
    expect(cursorRow(panel)).toContain("‹ iTerm2 (OSC 9) ›");
    await settingsWritten();
    expect(saved("preferredNotifChannel")).toBe("iterm2");
  });

  it("wraps from the first channel to the last on left, and back on right", () => {
    const first = DEFAULT_CONFIG;
    const last = steppedTerminalConfig(first, "notificationChannel", -1)?.cfg;
    expect(last?.preferredNotifChannel).toBe(NOTIFICATION_CHANNELS.at(-1));
    expect(
      steppedTerminalConfig(last ?? first, "notificationChannel", 1)?.cfg.preferredNotifChannel,
    ).toBe("auto");
  });

  it("takes the same step on Enter and Space as on right", async () => {
    for (const press of [key("return"), key("space", " "), key("right")]) {
      const panel = panelOn("Local notifications");
      panel.handleKey(press);
      await settingsWritten();
      expect(saved("preferredNotifChannel")).toBe("iterm2");
      rmSync(join(configDir, "settings.json"), { force: true });
    }
  });
});

describe("a picker row's geometry in the panel", () => {
  it("keeps the label column and the row inside the frame whichever channel shows", () => {
    const panel = panelOn("Local notifications");
    const valueColumn = cursorRow(panel).indexOf("‹");
    for (const _ of NOTIFICATION_CHANNELS) {
      const row = cursorRow(panel);
      expect(row.indexOf("‹")).toBe(valueColumn);
      expect(stringWidth(row)).toBeLessThanOrEqual(WIDTH);
      panel.handleKey(key("right"));
    }
  });

  it("changes only the row it steps, so a repaint carries that one line", () => {
    const panel = panelOn("Local notifications");
    const before = panel.render(WIDTH);
    panel.handleKey(key("right"));
    const after = panel.render(WIDTH);
    expect(after.length).toBe(before.length);
    const changed = after.filter((line, index) => line !== before[index]).map(stripAnsi);
    expect(changed).toEqual([cursorRow(panel)]);
  });

  it("holds an editor-mode description at one column in both modes", () => {
    const panel = panelOn("Editor mode");
    const before = cursorRow(panel).indexOf("(");
    panel.handleKey(key("right"));
    expect(cursorRow(panel)).toContain("‹ vim ›");
    expect(cursorRow(panel).indexOf("(")).toBe(before);
  });
});

describe("the other config rows of a fixed set", () => {
  it("marks a declared choice setting", () => {
    expect(cursorRow(panelOn("Dynamic workflow size"))).toContain("‹ Default (medium) ›");
  });

  it("marks the permission row and leaves switches, free text and opening rows unmarked", () => {
    expect(cursorRow(panelOn("Default permission mode"))).toContain("‹ Supervised ›");
    for (const label of ["Auto-compact", "Language", "Output style"]) {
      expect(cursorRow(panelOn(label))).not.toContain("‹");
    }
  });

  it("steps the permission row on Enter, as the right arrow does", () => {
    const panel = panelOn("Default permission mode");
    panel.handleKey(key("return"));
    expect(cursorRow(panel)).toContain("‹ Auto-accept edits ›");
    panel.handleKey(key("right"));
    expect(cursorRow(panel)).toContain("‹ Yolo ›");
  });
});

describe("the config list on a terminal too narrow for its values", () => {
  /** 40 columns: the 36-cell content leaves fewer than 12 cells beside the label column. */
  const NARROW = 40;

  function linesAfter(panel: StringViewPanel, width: number, label: string): string[] {
    const rows = panel.render(width).map(stripAnsi);
    const at = rows.findIndex((line) => line.trimStart().replace(/^❯ /, "").startsWith(label));
    return rows.slice(at, at + 2);
  }

  it("puts the cursor row's value under its label, complete and with both marks", () => {
    const panel = panelOn("Local notifications");
    panel.handleKey(key("right"));
    panel.handleKey(key("right"));
    panel.handleKey(key("right"));
    const [head, value] = linesAfter(panel, NARROW, "Local notifications");
    expect(head).toBe("  ❯ Local notifications");
    expect(value).toBe("      ‹ iTerm2 w/ Bell ›");
  });

  it("stacks the rows without the cursor too, their values unmarked", () => {
    const panel = panelOn("Local notifications");
    const [head, value] = linesAfter(panel, NARROW, "Editor mode");
    expect(head).toBe("    Editor mode");
    expect(value?.startsWith("      normal")).toBe(true);
    expect(value).not.toContain("‹");
  });

  it("keeps every row on one line at a width with room beside the labels", () => {
    const panel = panelOn("Local notifications");
    expect(linesAfter(panel, WIDTH, "Local notifications")[0]).toContain("‹ Auto ›");
  });

  it("repaints only the stepped value's line when stacked", () => {
    const panel = panelOn("Local notifications");
    const before = panel.render(NARROW);
    panel.handleKey(key("right"));
    const after = panel.render(NARROW);
    expect(after.length).toBe(before.length);
    const changed = after.filter((line, index) => line !== before[index]).map(stripAnsi);
    expect(changed).toEqual(["      ‹ iTerm2 (OSC 9) ›"]);
  });

  it("repaints only the two rows the cursor leaves and enters", () => {
    const panel = panelOn("Local notifications");
    const before = panel.render(NARROW);
    // Up from the window's lower edge moves the cursor without scrolling the window.
    panel.handleKey(key("up"));
    const after = panel.render(NARROW);
    expect(after.length).toBe(before.length);
    const changed = after.filter((line, index) => line !== before[index]).map(stripAnsi);
    expect(changed).toHaveLength(4);
    expect(changed[0]).toBe("  ❯ Editor mode");
    expect(changed[1]?.startsWith("      ‹ normal ›")).toBe(true);
    expect(changed.slice(2)).toEqual(["    Local notifications", "      Auto"]);
  });
});
