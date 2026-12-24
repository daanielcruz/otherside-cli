import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import {
  clear as clearBackgroundTasks,
  completeTask,
  resetEmitThrottleForTests,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { submitEphemeral } from "@/store/app-store/right-region-notices.ts";
import { overlayStore } from "@/store/overlay-stack/index.ts";
import { promptStore, setPromptBashMode } from "@/store/prompt/index.ts";
import { reportWindowAttention } from "@/store/window-attention/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
  type KeyEventData,
} from "@/terminal-runtime/input/key-decoder.js";
import { StringContainer } from "@/terminal-runtime/string-view/component.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewStatusBar } from "@/ui/chrome/status/string-view-status-bar.ts";
import { StringViewChromeRegion } from "@/ui/chrome/string-view-chrome-region.ts";
import { StringViewPromptDock } from "@/ui/chrome/string-view-prompt-dock.ts";
import { StringViewRunningAgents } from "@/ui/chrome/string-view-running-agents.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { createBackgroundTasksPanel } from "@/ui/panels/background-tasks/string-view.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const WIDTH = 100;
const INVERSE_ON = "\x1b[7m";
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const SHIFT_TAB = "\x1b[Z";
// A lone ESC byte waits for the rest of a sequence in the decoder, so the key is given whole.
const ESCAPE = { name: "escape", sequence: "\x1b" } as KeyEventData;

const originalColorLevel = chalk.level;
const initialAppState = appStore.getState();
const initialPromptState = promptStore.getState();
const initialOverlayState = overlayStore.getState();
const mountedRoots: StringViewRoot[] = [];
let configDir: string;
let savedConfigDir: string | undefined;

interface Chat {
  root: StringViewRoot;
  prompt: StringViewPrompt;
  sent: string[];
}

function mountedChat(): Chat {
  const sent: string[] = [];
  const prompt = new StringViewPrompt((text) => sent.push(text));
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  return mountedRoot(promptScreen, prompt, sent);
}

/** The footer the app draws: the prompt docked above the status rows and the agent rows. */
function mountedFooterChat(): Chat {
  const sent: string[] = [];
  const prompt = new StringViewPrompt((text) => sent.push(text));
  const dock = new StringViewPromptDock();
  dock.addChild(prompt);
  dock.addChild(new StringViewChromeRegion());
  dock.addChild(new StringViewRunningAgents());
  const promptScreen = new StringContainer();
  promptScreen.addChild(dock);
  return mountedRoot(promptScreen, prompt, sent);
}

function mountedRoot(
  promptScreen: StringContainer,
  prompt: StringViewPrompt,
  sent: string[],
): Chat {
  const transcript = new StringViewTranscript();
  const root = new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    new StringViewOverlayHost(),
  );
  root.mount({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    currentFocus: () => prompt,
  });
  mountedRoots.push(root);
  return { root, prompt, sent };
}

/** Terminal bytes through the host's order: the root first, then the focused prompt. */
function press(chat: Chat, bytes: string): void {
  const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, bytes);
  for (const event of events) {
    if (event.kind === "key") pressKey(chat, event);
  }
}

function pressKey(chat: Chat, key: KeyEventData): void {
  if (chat.root.handleKey(key) !== true) chat.prompt.handleKey(key);
}

function type(chat: Chat, text: string): void {
  for (const character of text) press(chat, character);
}

function rawStatusRow(width = WIDTH): string {
  return new StringViewStatusBar().render(width)[0] ?? "";
}

function statusRow(width = WIDTH): string {
  return stripAnsi(rawStatusRow(width)).trim();
}

/** The open panel's rows, built from the props it was opened with. */
function openedPanelRows(): string {
  const [entry] = overlayStore.getState().openStack;
  const panel = createBackgroundTasksPanel(() => {}, entry?.props);
  panel.mount?.({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
  const rows = panel.render(WIDTH).map(stripAnsi);
  panel.unmount?.();
  return rows.join("\n");
}

/** The frame row the real cursor parks on, and its column, from the frame as drawn. */
function parkedCursor(chat: Chat): { row: string; column: number } | null {
  const frame = chat.root.render(WIDTH).map((row) => stripAnsi(row).trimEnd());
  const caret = chat.root.caret(WIDTH);
  return caret === null ? null : { row: frame[caret.row] ?? "", column: caret.column };
}

function promptRow(chat: Chat, text: string): string {
  return chat.prompt.render(WIDTH).find((row) => stripAnsi(row).includes(text)) ?? "";
}

function pillFocused(): boolean {
  return appStore.getState().view.bgPillFocused;
}

function openPanels(): string[] {
  return overlayStore.getState().openStack.map((entry) => entry.name);
}

function runningShell(): ReturnType<typeof startTask> {
  return startTask({
    parentToolCallId: "call-sleep-60",
    agentName: "shell",
    kind: "shell",
    description: "sleep 60",
    isBackgrounded: true,
  });
}

function sessionInMode(permissionMode: PermissionMode): void {
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode,
      multiProvider: false,
    },
  });
}

beforeEach(() => {
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), "otherside-status-pill-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  chalk.level = 3;
  registerAllProviders();
  reportWindowAttention(true);
  // The pill is drawn only as the tail of a permission chip, so the key tests run in
  // a mode that has one; the default mode's own rows are pinned further down.
  sessionInMode("accept-edits");
});

afterEach(() => {
  for (const root of mountedRoots) root.unmount();
  mountedRoots.length = 0;
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  appStore.setState(() => initialAppState);
  promptStore.setState(() => initialPromptState);
  overlayStore.setState(() => initialOverlayState);
  chalk.level = originalColorLevel;
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(configDir);
});

describe("keys on the background pill", () => {
  test("typing on the pill lands in the prompt, lights the caret, and Enter sends it", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);
    type(chat, "abc");

    expect(chat.prompt.getText()).toBe("abc");
    expect(pillFocused()).toBe(false);
    expect(promptRow(chat, "abc")).toContain(INVERSE_ON);

    press(chat, ENTER);

    expect(chat.sent).toEqual(["abc"]);
    expect(openPanels()).toEqual([]);
  });

  test("a paste on the pill lands in the prompt the same way", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);
    press(chat, "\x1b[200~pasted words\x1b[201~");

    expect(chat.prompt.getText()).toBe("pasted words");
    expect(pillFocused()).toBe(false);
  });

  test("↑ after typing on the pill acts in the prompt, and Enter still sends the draft", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);
    type(chat, "dsadasds");
    press(chat, UP);

    expect(pillFocused()).toBe(false);
    expect(promptRow(chat, "dsadasds")).toContain(INVERSE_ON);

    press(chat, ENTER);

    expect(chat.sent).toEqual(["dsadasds"]);
    expect(openPanels()).toEqual([]);
  });

  test("Escape steps off the pill", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);
    pressKey(chat, ESCAPE);

    expect(pillFocused()).toBe(false);
  });

  test("the cursor returns to the prompt when the pill's work ends under it", () => {
    const shell = runningShell();
    const chat = mountedChat();
    press(chat, DOWN);

    resetEmitThrottleForTests();
    completeTask(shell.id, { content: "done", isError: false });

    expect(statusRow()).not.toContain("1 shell");
    expect(pillFocused()).toBe(false);
    press(chat, ENTER);
    expect(openPanels()).toEqual([]);
  });

  test("a pill the row does not draw is not focusable", () => {
    runningShell();
    const chat = mountedChat();
    setPromptBashMode(true);

    expect(statusRow()).not.toContain("1 shell");
    press(chat, DOWN);

    expect(pillFocused()).toBe(false);
  });

  test("the pill gives up the cursor when the prompt's own line takes its row", () => {
    runningShell();
    const chat = mountedChat();
    press(chat, DOWN);

    setPromptBashMode(true);

    expect(pillFocused()).toBe(false);
  });
});

describe("the terminal cursor and the background pill", () => {
  const PROMPT_CURSOR = { row: "❯", column: 2 };
  const PILL_CURSOR = { row: "  ⏵⏵ auto-accept edits on · 1 shell", column: 0 };

  test("↓ onto the pill parks the cursor at the start of the pill's row", () => {
    runningShell();
    const chat = mountedFooterChat();
    expect(parkedCursor(chat)).toEqual(PROMPT_CURSOR);

    press(chat, DOWN);

    expect(pillFocused()).toBe(true);
    expect(parkedCursor(chat)).toEqual(PILL_CURSOR);
  });

  test("leaving the pill for the prompt brings the cursor back to the caret", () => {
    runningShell();
    const chat = mountedFooterChat();
    press(chat, DOWN);
    expect(parkedCursor(chat)).toEqual(PILL_CURSOR);

    pressKey(chat, ESCAPE);
    expect(parkedCursor(chat)).toEqual(PROMPT_CURSOR);

    press(chat, DOWN);
    type(chat, "ab");
    expect(parkedCursor(chat)).toEqual({ row: `${Glyph.promptChevron}ab`, column: 4 });
  });
});

const SQUEEZE_NOTICE = "a notice long enough to squeeze it";
// The focused pill: the accent colour in inverse video around the bare label, with
// no fill colour, no bold and no padding of its own. The accent is the dark theme's
// panel accent, rgb(177,185,249).
const INVERTED_PILL = /\x1b\[38;2;177;185;249m\x1b\[7m1 shell\x1b\[/;
const BACKGROUND_ON = /\x1b\[48;/;
const BOLD_ON = "\x1b[1m";

/** The status row's bytes from the joiner before the pill on, past any mode chip. */
function pillBytes(raw: string): string {
  return raw.slice(raw.lastIndexOf("·") + 1);
}

const MODE_ROWS: [PermissionMode, string, string][] = [
  ["default", "1 shell", "1 shell"],
  ["accept-edits", "⏵⏵ auto-accept edits on · 1 shell", "⏵⏵ auto-accept edits on · 1 shell"],
  ["yolo", "⏵⏵ yolo mode on · 1 shell", "⏵⏵ yolo mode on · 1 shell"],
];

describe.each(MODE_ROWS)("the background pill in %s mode", (mode, row, focusedRow) => {
  beforeEach(() => sessionInMode(mode));

  test("an 80-column row shows the pill after any mode chip, with no key after it", () => {
    runningShell();

    expect(statusRow(80)).toBe(row);
    expect(rawStatusRow(80)).not.toMatch(BACKGROUND_ON);
    expect(rawStatusRow(80)).not.toContain(INVERSE_ON);
  });

  test("↓ focuses the pill, which inverts its accent colour and names no key", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);

    expect(pillFocused()).toBe(true);
    expect(statusRow(80)).toBe(focusedRow);
    expect(rawStatusRow(80)).toMatch(INVERTED_PILL);
    expect(rawStatusRow(80)).not.toMatch(BACKGROUND_ON);
    expect(pillBytes(rawStatusRow(80))).not.toContain(BOLD_ON);
  });

  test("Enter on the focused pill opens the tasks panel with no command echoed above it", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);
    press(chat, ENTER);

    expect(openPanels()).toEqual(["tasks"]);
    expect(pillFocused()).toBe(false);
    expect(chat.sent).toEqual([]);
    const panelRows = openedPanelRows();
    expect(panelRows).toContain("Shell details");
    expect(panelRows).not.toContain("/tasks");
  });

  test("↓ on the focused pill with no agent rows below opens the tasks panel", () => {
    runningShell();
    const chat = mountedChat();

    press(chat, DOWN);
    press(chat, DOWN);

    expect(openPanels()).toEqual(["tasks"]);
    expect(pillFocused()).toBe(false);
    expect(openedPanelRows()).not.toContain("/tasks");
  });

  test("a notice sharing the 80-column row leaves the mode and the pill whole", () => {
    runningShell();
    submitEphemeral({
      key: "squeeze",
      text: SQUEEZE_NOTICE,
      lane: "statusbar",
      tone: "muted",
      priority: "immediate",
      durationMs: null,
    });

    const [left = "", right] = statusRow(80).split(/ {2,}(?=a notice)/);

    expect(left).toBe(row);
    expect(right).toBe(SQUEEZE_NOTICE);
  });
});

describe("the background pill across a mode change", () => {
  test("cycling into the default mode keeps the pill on the row and the cursor on it", () => {
    sessionInMode("yolo");
    runningShell();
    const chat = mountedFooterChat();
    press(chat, DOWN);
    expect(pillFocused()).toBe(true);

    press(chat, SHIFT_TAB);

    expect(statusRow(80)).toBe("1 shell");
    expect(pillFocused()).toBe(true);
    expect(rawStatusRow(80)).toMatch(INVERTED_PILL);
  });
});
