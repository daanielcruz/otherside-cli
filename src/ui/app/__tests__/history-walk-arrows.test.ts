import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clear as clearBackgroundTasks,
  resetEmitThrottleForTests,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { appStore } from "@/store/app-store/index.ts";
import { overlayStore } from "@/store/overlay-stack/index.ts";
import { promptStore } from "@/store/prompt/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.ts";
import { StringContainer } from "@/terminal-runtime/string-view/component.ts";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const BACKSPACE = "\x7f";
const RETURN = "\r";

const initialAppState = appStore.getState();
const initialPromptState = promptStore.getState();
const initialOverlayState = overlayStore.getState();
let root: StringViewRoot;
let prompt: StringViewPrompt;
let configDir: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), "otherside-history-arrows-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  registerAllProviders();
  const transcript = new StringViewTranscript();
  prompt = new StringViewPrompt();
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  root = new StringViewRoot(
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
  startTask({
    parentToolCallId: "call-sleep-90",
    agentName: "shell",
    kind: "shell",
    description: "sleep 90",
    isBackgrounded: true,
  });
});

afterEach(() => {
  root.unmount();
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  appStore.setState(() => initialAppState);
  promptStore.setState(() => initialPromptState);
  overlayStore.setState(() => initialOverlayState);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(configDir);
});

/** Terminal bytes through the host's order: the root first, then the focused prompt. */
function press(bytes: string, times = 1): void {
  for (let pressed = 0; pressed < times; pressed++) {
    const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, bytes);
    for (const event of events) {
      if (event.kind === "key" && root.handleKey(event) !== true) prompt.handleKey(event);
    }
  }
}

function type(text: string): void {
  for (const character of text) press(character);
}

function pillFocused(): boolean {
  return appStore.getState().view.bgPillFocused;
}

describe("↓ on an emptied history entry with the shell pill showing", () => {
  test("brings the draft back instead of stepping onto the pill", () => {
    type("older prompt");
    press(RETURN);
    type("dsadasds");

    press(UP);
    press(BACKSPACE, "older prompt".length);
    press(DOWN);

    expect(prompt.getText()).toBe("dsadasds");
    expect(pillFocused()).toBe(false);
  });

  test("steps onto the pill once the walk is back on an empty draft", () => {
    type("older prompt");
    press(RETURN);

    press(UP);
    press(BACKSPACE, "older prompt".length);
    press(DOWN);
    expect(pillFocused()).toBe(false);

    press(DOWN);
    expect(pillFocused()).toBe(true);
  });
});
