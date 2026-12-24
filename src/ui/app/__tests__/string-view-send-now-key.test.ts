import { afterEach, describe, expect, test } from "bun:test";
import { setPromptText } from "@/store/prompt/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
  type KeyEventData,
} from "@/terminal-runtime/input/key-decoder.js";
import { StringContainer } from "@/terminal-runtime/string-view/component.js";
import { StringViewAgentDocument } from "@/ui/app/string-view-agent-document.ts";
import { StringViewRoot } from "@/ui/app/string-view-root.ts";
import { releaseCtrlXChord } from "@/ui/input/ctrl-x-chord.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";
import { StringViewOverlayHost } from "@/ui/panels/string-view-overlay-host.ts";
import { StringViewDetailedTranscript } from "@/ui/transcript/string-view-detailed-transcript.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const CTRL_X_KEY = { name: "x", ctrl: true } as KeyEventData;
const CTRL_S_KEY = { name: "s", ctrl: true } as KeyEventData;
const CTRL_RETURN_KEY = { name: "return", ctrl: true, sequence: "\r" } as KeyEventData;

const mounted: { root: StringViewRoot; prompt: StringViewPrompt }[] = [];

function mountedRoot(): {
  root: StringViewRoot;
  prompt: StringViewPrompt;
  sent: string[];
  sends: () => number;
} {
  const sent: string[] = [];
  let sends = 0;
  const transcript = new StringViewTranscript();
  const prompt = new StringViewPrompt((text) => sent.push(text));
  const promptScreen = new StringContainer();
  promptScreen.addChild(prompt);
  const root = new StringViewRoot(
    promptScreen,
    prompt,
    transcript,
    new StringViewDetailedTranscript(transcript),
    new StringViewAgentDocument(),
    new StringViewOverlayHost(),
    undefined,
    undefined,
    undefined,
    () => {
      sends += 1;
      return true;
    },
  );
  root.mount({
    requestRender: () => {},
    pushFocus: () => {},
    popFocus: () => {},
    currentFocus: () => prompt,
  });
  mounted.push({ root, prompt });
  return { root, prompt, sent, sends: () => sends };
}

afterEach(() => {
  for (const { root } of mounted.splice(0)) root.unmount();
  releaseCtrlXChord();
  setPromptText("");
});

describe("the send-now key", () => {
  test("ctrl+x ctrl+s sends the queue now, the draft going along first", () => {
    const { root, prompt, sent, sends } = mountedRoot();
    setPromptText("draft goes too");

    expect(root.handleKey(CTRL_X_KEY)).toBe(true);
    expect(root.handleKey(CTRL_S_KEY)).toBe(true);

    expect(sent).toEqual(["draft goes too"]);
    expect(prompt.getText()).toBe("");
    expect(sends()).toBe(1);
  });

  test("ctrl+return sends the queue now in one press", () => {
    const { root, sends } = mountedRoot();

    expect(root.handleKey(CTRL_RETURN_KEY)).toBe(true);

    expect(sends()).toBe(1);
  });

  test.each([
    "\x1b[13;5u",
    "\x1b[27;5;13~",
  ])("decodes extended Ctrl+Return %p into immediate queue delivery", (sequence) => {
    const { root, prompt, sent, sends } = mountedRoot();
    setPromptText("draft goes too");
    const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, sequence);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event?.kind).toBe("key");
    if (event?.kind !== "key") throw new Error("Expected an extended key event");
    expect(event.name).toBe("return");
    expect(event.ctrl).toBe(true);
    expect(root.handleKey(event)).toBe(true);
    expect(sent).toEqual(["draft goes too"]);
    expect(prompt.getText()).toBe("");
    expect(sends()).toBe(1);
  });

  test("ctrl+s without the prefix is left to the prompt's stash", () => {
    const { root, sends } = mountedRoot();

    expect(root.handleKey(CTRL_S_KEY)).toBe(false);

    expect(sends()).toBe(0);
  });
});
