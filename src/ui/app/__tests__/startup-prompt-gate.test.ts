import { afterEach, describe, expect, test } from "bun:test";
import { askGroup, clear as clearQuestions } from "@/kernel/channels/ask.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { setPromptText } from "@/store/prompt/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.js";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import type { StringViewDispatch } from "@/ui/app/dispatch/string-view-dispatch.ts";
import { askFolderTrust } from "@/ui/app/folder-trust-prompt.ts";
import { buildStringViewRoot, type StringViewRoot } from "@/ui/app/string-view-root.ts";

const WIDTH = 80;
const PROMPT_ROW = /^❯/;
/** Long enough for a question that was drawn to count as read. */
const UNREAD_QUESTION_WAIT_MS = 200;

const mounted: StringViewRoot[] = [];

/** A root on a terminal of its own: every key reaches the root first, then whatever has focus, as on screen. */
function launchView(): {
  root: StringViewRoot;
  type: (text: string) => void;
  rows: () => string[];
  sent: string[];
  questionRead: () => Promise<void>;
} {
  const sent: string[] = [];
  const turnDispatch = {
    submit: (text: string) => sent.push(text),
    session: { messages: [] },
  } as unknown as StringViewDispatch;
  const root = buildStringViewRoot({}, turnDispatch, [], { promptOpensLater: true });
  const focus = new StringFocusStack();
  root.mount({
    requestRender: () => {},
    pushFocus: (target) => focus.push(target),
    popFocus: (target) => focus.pop(target),
    currentFocus: () => focus.current(),
    terminalRows: () => 40,
  });
  mounted.push(root);
  const type = (text: string): void => {
    const [events] = decodeTerminalInput({ ...FRESH_INPUT_DECODE_STATE }, text);
    for (const event of events) {
      if (event.kind !== "key") continue;
      if (!root.handleKey(event)) focus.route(event);
    }
  };
  const rows = (): string[] => root.render(WIDTH).map((row) => stripAnsi(row));
  const questionRead = async (): Promise<void> => {
    rows();
    await Bun.sleep(UNREAD_QUESTION_WAIT_MS);
  };
  return { root, type, rows, sent, questionRead };
}

afterEach(() => {
  for (const root of mounted.splice(0)) root.unmount();
  clearQuestions();
  overlayStore.setState(() => ({ openStack: [], pendingChain: [], slices: {} }));
  setPromptText("");
});

describe("the prompt during a launch's first questions", () => {
  test("is not drawn and edits nothing until the questions are settled", () => {
    const { root, type, rows, sent } = launchView();
    expect(rows().some((row) => PROMPT_ROW.test(row))).toBe(false);

    type("hello");
    expect(sent).toEqual([]);
    expect(rows().some((row) => row.includes("hello"))).toBe(false);

    root.openPrompt();
    expect(rows().some((row) => PROMPT_ROW.test(row) && row.includes("hello"))).toBe(true);
  });

  test("keys typed before a question appears go to the prompt, never to the question", async () => {
    const { root, type, sent, questionRead } = launchView();
    // Typed while nothing was asked yet: Enter here must not pick the question's first row.
    type("first message\r");

    const answer = askGroup([
      {
        question: "Trust this folder?",
        multiSelect: false,
        allowChat: false,
        options: [
          { label: "No, exit", description: "" },
          { label: "Yes, I trust this folder", description: "" },
        ],
      },
    ]);
    // Typed with the question on screen: these are for it.
    await questionRead();
    type("\x1b[B\r");
    const result = await answer;
    expect(result).toEqual({
      declined: false,
      answers: [{ question: "Trust this folder?", answer: "Yes, I trust this folder" }],
    });
    expect(sent).toEqual([]);

    root.openPrompt();
    expect(sent).toEqual(["first message"]);
  });

  test("text typed before and after a panel shown at start is one message", () => {
    const { root, type, sent } = launchView();
    type("ab");
    overlayStack.open("theme");
    expect(overlayStore.getState().openStack.at(-1)?.name).toBe("theme");
    overlayStack.closeTop();

    root.openPrompt();
    type("c\r");
    expect(sent).toEqual(["abc"]);
  });

  test("leaving and suspending are never held for the prompt", () => {
    const { root } = launchView();
    const [events] = decodeTerminalInput({ ...FRESH_INPUT_DECODE_STATE }, "\x03\x04\x1a");
    for (const event of events) {
      if (event.kind === "key") expect(root.handleKey(event)).toBe(false);
    }
  });
});

describe("the folder trust question at start", () => {
  test("keeps keys typed before it appears for the prompt and answers only keys typed at it", async () => {
    const { root, type, sent, questionRead } = launchView();
    type("first message\r");

    const answer = askFolderTrust("/work/projects/sample-app", "start");
    expect(overlayStore.getState().openStack.at(-1)?.name).toBe("folderTrust");
    await questionRead();
    type("\x1b[B\r");
    expect(await answer).toBe("trust");
    expect(sent).toEqual([]);

    root.openPrompt();
    expect(sent).toEqual(["first message"]);
  });

  test("keeps for the prompt the keys that reach it before it has been on screen to be read", async () => {
    const { root, type, rows, sent, questionRead } = launchView();
    let answered = false;
    const answer = askFolderTrust("/work/projects/sample-app", "start").then((value) => {
      answered = true;
      return value;
    });
    // Buffered while the launch started: they arrive with the question just drawn.
    rows();
    type("abc\x1b[B\r");
    await Bun.sleep(0);
    expect(answered).toBe(false);
    expect(rows().some((row) => row.includes("❯ No, exit"))).toBe(true);

    await questionRead();
    type("\x1b[B\r");
    expect(await answer).toBe("trust");

    root.openPrompt();
    expect(sent).toEqual(["abc"]);
  });
});
