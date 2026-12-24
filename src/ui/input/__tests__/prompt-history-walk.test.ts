import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { promptStore, setPromptBashMode, setPromptText } from "@/store/prompt/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
  type KeyEventData,
} from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { StringViewPrompt } from "@/ui/input/string-view-prompt.ts";

const UP = "\x1b[A";
const DOWN = "\x1b[B";
const BACKSPACE = "\x7f";
const RETURN = "\r";
// A lone ESC byte waits for the rest of a sequence in the decoder, so the key is given whole.
const ESCAPE = { kind: "key", name: "escape", sequence: "\x1b" } as KeyEventData;
const RECALLED = "Run the bash command sleep 90 in the background";

const initialPromptState = promptStore.getState();
let prompt: StringViewPrompt;
let submitted: string[];
let configDir: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = mkdtempSync(join(tmpdir(), "otherside-history-walk-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  setPromptText("");
  setPromptBashMode(false);
  setActivePasteStore(createPasteStore("history-walk-test"));
  submitted = [];
  prompt = new StringViewPrompt((text) => submitted.push(text));
  prompt.mount({ requestRender() {}, pushFocus() {}, popFocus() {} });
});

afterEach(() => {
  prompt.unmount();
  setActivePasteStore(null);
  promptStore.setState(() => initialPromptState);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(configDir);
});

function press(bytes: string, times = 1): void {
  for (let pressed = 0; pressed < times; pressed++) {
    const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, bytes);
    for (const event of events) {
      if (event.kind === "key") prompt.handleKey(event);
    }
  }
}

function type(text: string): void {
  for (const character of text) press(character);
}

function send(...entries: string[]): void {
  for (const entry of entries) {
    type(entry);
    press(RETURN);
  }
}

function historyHeader(): string | null {
  return /History \d+\/\d+/.exec(stripAnsi(prompt.render(80)[0] ?? ""))?.[0] ?? null;
}

describe("a draft typed before walking history", () => {
  it("comes back on ↓ after the recalled entry is backspaced away", () => {
    send(RECALLED);
    type("dsadasds");

    press(UP);
    expect(prompt.getText()).toBe(RECALLED);
    expect(historyHeader()).toBe("History 1/1");

    press(BACKSPACE, RECALLED.length);
    expect(prompt.getText()).toBe("");
    expect(historyHeader()).toBeNull();

    press(DOWN);
    expect(prompt.getText()).toBe("dsadasds");
    expect(prompt.getCaretOffset()).toBe(0);
    expect(historyHeader()).toBeNull();
  });

  it("comes back on ↓ after the recalled entry is edited, and ↑ returns to the edit", () => {
    send("first", "second");
    type("draft");

    press(UP);
    type(" edited");
    expect(historyHeader()).toBeNull();

    press(DOWN);
    expect(prompt.getText()).toBe("draft");

    press(UP);
    expect(prompt.getText()).toBe("second edited");
    press(UP);
    expect(prompt.getText()).toBe("first");
  });

  it("keeps an edit to an older entry while the walk moves past it and back", () => {
    send("first", "second");
    type("draft");

    press(UP, 2);
    type("!");
    expect(prompt.getText()).toBe("first!");

    press(DOWN);
    expect(prompt.getText()).toBe("second");
    expect(historyHeader()).toBe("History 1/2");
    press(UP);
    expect(prompt.getText()).toBe("first!");
    press(DOWN, 2);
    expect(prompt.getText()).toBe("draft");
  });

  it("is what ↓ at the newest entry lands on, and a further ↓ leaves it be", () => {
    send("only");
    type("draft");

    press(UP);
    press(DOWN);
    expect(prompt.getText()).toBe("draft");

    press(DOWN);
    expect(prompt.getText()).toBe("draft");
  });

  it("is parked again from what the draft has become when ↑ leaves it a second time", () => {
    send("only");
    type("draft");

    press(UP);
    press(DOWN);
    type("new ");
    press(UP);
    press(DOWN);

    expect(prompt.getText()).toBe("new draft");
  });

  it("comes back down through a recalled shell entry", () => {
    send("!ls", "plain");
    type("draft");

    press(UP, 2);
    expect(prompt.getText()).toBe("ls");
    expect(prompt.isBashMode()).toBe(true);

    press(DOWN);
    expect(prompt.getText()).toBe("plain");
    expect(prompt.isBashMode()).toBe(false);
    press(DOWN);
    expect(prompt.getText()).toBe("draft");
  });

  it("keeps an empty shell draft in shell mode once the walk is back on it", () => {
    send("!ls", "plain");
    type("!");

    press(UP);
    expect(prompt.getText()).toBe("ls");
    press(DOWN);

    expect(prompt.getText()).toBe("");
    expect(prompt.isBashMode()).toBe(true);
  });
});

describe("a multiline draft and history", () => {
  it("moves the caret through the draft's rows before ↑ parks it, and ↓ restores it whole", () => {
    send("older");
    type("line one\\");
    press(RETURN);
    type("line two");

    press(UP);
    expect(prompt.getText()).toBe("line one\nline two");
    press(UP);
    expect(prompt.getText()).toBe("older");

    press(DOWN);
    expect(prompt.getText()).toBe("line one\nline two");
    expect(prompt.getCaretOffset()).toBe(0);

    press(DOWN);
    expect(prompt.getText()).toBe("line one\nline two");
    expect(prompt.getCaretOffset()).toBeGreaterThan("line one".length);
  });

  it("lands ↓ on the top row of a newer multiline entry, so ↓ crosses it before stepping on", () => {
    send("oldest");
    type("one\\");
    press(RETURN);
    type("two");
    press(RETURN);
    send("newest");

    press(UP, 4);
    expect(prompt.getText()).toBe("oldest");

    press(DOWN);
    expect(prompt.getText()).toBe("one\ntwo");
    expect(prompt.getCaretOffset()).toBe(0);
    press(DOWN);
    expect(prompt.getText()).toBe("one\ntwo");
    expect(prompt.getCaretOffset()).toBe("one\n".length);
    press(DOWN);
    expect(prompt.getText()).toBe("newest");
  });
});

describe("leaving a history walk", () => {
  it("drops the parked draft and every edit when Esc clears the prompt", () => {
    send("first", "second");
    type("draft");
    press(UP);
    type(" edited");
    press(UP);

    prompt.handleKey(ESCAPE);
    prompt.handleKey(ESCAPE);
    expect(prompt.getText()).toBe("");

    press(DOWN);
    expect(prompt.getText()).toBe("");
    press(UP);
    expect(prompt.getText()).toBe("second");
  });

  it("drops the parked draft and every edit when Ctrl+C clears the prompt", () => {
    send("first", "second");
    type("draft");
    press(UP);
    type(" edited");
    press(UP);

    press("\x03");
    expect(prompt.getText()).toBe("");

    press(DOWN);
    expect(prompt.getText()).toBe("");
    press(UP);
    expect(prompt.getText()).toBe("second");
  });

  it("drops the parked draft and every edit when the edited entry is sent", () => {
    send("first", "second");
    type("draft");
    press(UP);
    type(" again");
    press(UP);
    type(" edited");
    press(DOWN);
    press(RETURN);
    expect(submitted.at(-1)).toBe("second again");

    press(DOWN);
    expect(prompt.getText()).toBe("");
    press(UP, 2);
    expect(prompt.getText()).toBe("second");
    press(UP);
    expect(prompt.getText()).toBe("first");
  });
});
