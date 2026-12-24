import { afterEach, describe, expect, test } from "bun:test";
import { askGroup, clear as clearQuestions } from "@/kernel/channels/ask.ts";
import {
  ask as askPermission,
  clear as clearPermissions,
  type PermissionResult,
} from "@/kernel/channels/permission.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.js";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { buildStringViewRoot, type StringViewRoot } from "@/ui/app/string-view-root.ts";
import { endTypingHold, isTypingInPrompt, TYPING_PAUSE_MS } from "@/ui/input/typing-hold.ts";

const WIDTH = 80;
const mounted: StringViewRoot[] = [];

/** A live session's view: every key reaches the root first, then whatever has focus, as on screen. */
function liveView(): { type: (text: string) => void; screen: () => string; sent: string[] } {
  const sent: string[] = [];
  const turnDispatch = {
    submit: (text: string) => sent.push(text),
    session: { messages: [] },
  } as unknown as StringViewDispatch;
  const root = buildStringViewRoot({}, turnDispatch, []);
  const focus = new StringFocusStack();
  root.mount({
    requestRender: () => {},
    pushFocus: (target) => focus.push(target),
    popFocus: (target) => focus.pop(target),
    currentFocus: () => focus.current(),
    terminalRows: () => 60,
  });
  mounted.push(root);
  const type = (text: string): void => {
    const [events] = decodeTerminalInput({ ...FRESH_INPUT_DECODE_STATE }, text);
    for (const event of events) {
      if (event.kind !== "key") continue;
      if (!root.handleKey(event)) focus.route(event);
    }
  };
  const screen = (): string =>
    root
      .render(WIDTH)
      .map((row) => stripAnsi(row))
      .join("\n");
  return { type, screen, sent };
}

function requestPermission(): { answered: () => PermissionResult | null } {
  let result: PermissionResult | null = null;
  void askPermission({
    toolName: "Bash",
    argsPreview: "rm -rf build",
    rule: null,
    input: { command: "rm -rf build" },
  }).then((answer) => {
    result = answer;
  });
  return { answered: () => result };
}

/** The pause in typing a request waits for, without waiting it out in real time. */
function pauseTyping(): void {
  endTypingHold();
}

afterEach(() => {
  for (const root of mounted.splice(0)) root.unmount();
  clearPermissions();
  clearQuestions();
  overlayStore.setState(() => ({ openStack: [], pendingChain: [], slices: {} }));
  endTypingHold();
  setPromptText("");
});

describe("a request that interrupts someone typing", () => {
  test("a permission request waits while the draft is typed, and Enter sends the draft instead of answering it", async () => {
    const { type, screen, sent } = liveView();
    type("please also ");
    const permission = requestPermission();
    await Bun.sleep(0);

    expect(isTypingInPrompt()).toBe(true);
    // Indented, on the row right above the prompt's top rule.
    const rows = screen().split("\n");
    const waiting = rows.indexOf("  Waiting for permission…");
    expect(waiting).toBeGreaterThan(-1);
    expect(rows[waiting + 1]?.startsWith("─")).toBe(true);
    expect(screen()).toContain("please also");

    type("check the logs\r");
    await Bun.sleep(0);
    expect(sent).toEqual(["please also check the logs"]);
    expect(permission.answered()).toBeNull();
    // Sending ended the typing, so the request now has the screen and the keyboard.
    expect(screen()).toContain("rm -rf build");
    expect(screen()).not.toContain("Waiting for permission…");
  });

  test("a draft survives a permission request answered after a pause", async () => {
    const { type, screen, sent } = liveView();
    type("half a thought");
    const permission = requestPermission();
    await Bun.sleep(0);
    pauseTyping();

    expect(screen()).toContain("rm -rf build");
    type("\x1b[B\r");
    await Bun.sleep(0);
    expect(permission.answered()).not.toBeNull();

    type(", finished\r");
    expect(sent).toEqual(["half a thought, finished"]);
  });

  test("a question waits while someone types and keeps none of the typed keys", async () => {
    const { type, sent } = liveView();
    type("a");
    let answered = false;
    void askGroup([
      {
        question: "Pick one",
        multiSelect: false,
        allowChat: false,
        options: [
          { label: "first", description: "" },
          { label: "second", description: "" },
        ],
      },
    ]).then(() => {
      answered = true;
    });
    await Bun.sleep(0);
    type("1b\r");
    await Bun.sleep(0);
    expect(answered).toBe(false);
    expect(sent).toEqual(["a1b"]);
  });

  test("a panel the app raises waits for the pause; one opened from the prompt does not", () => {
    const { type, screen } = liveView();
    type("draft");
    overlayStack.open("help");
    expect(screen()).toContain("Waiting for permission…");
    type("ed");
    expect(screen()).toContain("drafted");

    pauseTyping();
    expect(screen()).not.toContain("Waiting for permission…");
    overlayStack.closeTop();

    type(" more");
    expect(isTypingInPrompt()).toBe(true);
    type("\x1bp");
    expect(overlayStore.getState().openStack.at(-1)?.name).toBe("model");
    expect(screen()).not.toContain("Waiting for permission…");
  });

  test("a waiting request takes the keyboard by itself once typing pauses", async () => {
    const { type, screen } = liveView();
    type("still typing");
    const permission = requestPermission();
    await Bun.sleep(0);
    expect(screen()).not.toContain("rm -rf build");

    await Bun.sleep(TYPING_PAUSE_MS + 100);
    expect(screen()).toContain("rm -rf build");
    type("\r");
    await Bun.sleep(0);
    expect(permission.answered()).not.toBeNull();
  });
});
