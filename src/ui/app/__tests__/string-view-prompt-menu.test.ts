import { afterEach, expect, spyOn, test } from "bun:test";
import { appStore } from "@/store/app-store/index.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { getPromptText, isPromptMenuOpen, promptStore } from "@/store/prompt/index.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import { onSubmitRef } from "@/store/turn-run/index.ts";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.js";
import { ModelTerminal } from "@/terminal-runtime/string-view/__tests__/model-terminal.ts";
import { StringFocusStack } from "@/terminal-runtime/string-view/focus.js";
import { InlineRowPainter } from "@/terminal-runtime/string-view/row-emitter.js";
import { ERASE_SCREEN, ERASE_SCROLLBACK } from "@/terminal-runtime/terminal/control-sequences.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { buildStringViewRoot, type StringViewRoot } from "@/ui/app/string-view-root.ts";
import { endTypingHold } from "@/ui/input/typing-hold.ts";
import * as panelRegistry from "@/ui/panels/string-view-registry.ts";
import { Glyph } from "@/ui/theme/theme.ts";

const width = 132;
const height = 42;
const initialApp = appStore.getState();
const initialPrompt = promptStore.getState();
const initialOverlay = overlayStore.getState();
const initialSubmit = onSubmitRef.current;
const initialEntries = getTranscriptEntries();
let mounted: StringViewRoot | undefined;

afterEach(() => {
  mounted?.unmount();
  onSubmitRef.current = initialSubmit;
  overlayStore.setState(() => initialOverlay);
  promptStore.setState(() => initialPrompt);
  appStore.setState(() => initialApp);
  transcriptActions.replace(initialEntries);
});

function plain(row: string): string {
  return stripAnsi(row).trimEnd();
}

function conversation(turns: number) {
  const entries = Array.from({ length: turns }, (_, index) => [
    { id: `u${index}`, kind: "user" as const, text: `question-${index}` },
    { id: `a${index}`, kind: "assistant" as const, text: `reply-${index}` },
  ]).flat();
  const root = buildStringViewRoot({}, undefined, entries);
  mounted = root;
  const focus = new StringFocusStack();
  root.mount({
    requestRender: () => {},
    pushFocus: (target) => focus.push(target),
    popFocus: (target) => focus.pop(target),
    currentFocus: () => focus.current(),
    terminalRows: () => height,
  });
  const painter = new InlineRowPainter();
  const terminal = new ModelTerminal(height, 0, [], width);
  const geometry = () => ({
    width,
    height,
    caret: root.caret(width),
    transient: root.transientFooter(),
  });
  const frame = root.render(width);
  const history = root.snapshotScrollback(width);
  const settled = history.map(plain);
  terminal.feed(painter.paintScrollback(history, frame, geometry()).bytes);
  expect(terminal.visible().join("\n")).toContain(`reply-${turns - 1}`);

  function paint(input = "") {
    const [events, state] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, input);
    const [pending] = decodeTerminalInput(state, null);
    for (const event of [...events, ...pending]) {
      if (event.kind === "key" && !root.handleKey(event)) focus.route(event);
    }
    const live = root.render(width);
    const batch = root.takeScrollbackBatch(width);
    if (batch.mode !== "idle" && batch.mode !== "add") throw new Error(batch.mode);
    const additions = batch.mode === "add" ? batch.rows : [];
    settled.push(...additions.map(plain));
    const { bytes } = painter.commitScrollback(additions, live, geometry());
    expect(bytes).not.toContain(ERASE_SCREEN);
    expect(bytes).not.toContain(ERASE_SCROLLBACK);
    terminal.feed(bytes);
    return { bytes, live };
  }

  function expectDraft(draft: string) {
    const frozen = terminal.scrollback().length;
    const screen = terminal.visible();
    const caret = root.caret(width);
    if (!caret) throw new Error("Missing prompt caret");
    expect(terminal.scrollback()).toEqual(settled.slice(0, frozen));
    expect(screen.slice(0, terminal.cursorRow() - caret.row)).toEqual(settled.slice(frozen));
    expect(getPromptText()).toBe(draft);
    expect(screen[terminal.cursorRow()]).toBe(Glyph.promptChevron + draft);
    expect(terminal.cursorColumn()).toBe(2 + draft.length);
  }

  return { root, terminal, paint, expectDraft, settled };
}

for (const { turns, scrolls } of [
  { turns: 40, scrolls: true },
  { turns: 1, scrolls: false },
]) {
  test(`slash suggestions preserve the conversation across cycles (turns: ${turns})`, () => {
    const { terminal, paint, expectDraft, settled } = conversation(turns);
    const before = terminal.scrollback().length;
    const opening = paint("/");
    expect(opening.bytes).not.toMatch(/question-|reply-/);
    expect(isPromptMenuOpen()).toBe(true);
    expectDraft("/");
    const frozen = [...terminal.scrollback()];
    expect(frozen).toHaveLength(Math.max(0, settled.length + opening.live.length - height));
    expect(frozen.length > before).toBe(scrolls);

    for (const [key, draft] of [
      ["h", "/h"],
      ["e", "/he"],
      ["l", "/hel"],
      ["p", "/help"],
      ["\x1b", "/help"],
      ["\x7f", "/hel"],
      ["p", "/help"],
      ["\x1b", "/help"],
    ] as const) {
      const { bytes } = paint(key);
      expect(bytes).not.toMatch(/question-|reply-/);
      expect(isPromptMenuOpen()).toBe(key !== "\x1b");
      expectDraft(draft);
      expect(terminal.scrollback()).toEqual(frozen);
      if (draft === "/help") {
        const suggestion = terminal.visible().some((row) => row.startsWith("/help "));
        expect(suggestion).toBe(key !== "\x1b");
      }
    }
  });
}

test("an append while filtering commands appears once above the open menu", () => {
  const { paint, expectDraft, terminal } = conversation(40);
  paint("/");
  transcriptActions.settle({ id: "next", kind: "assistant", text: "new arrival" });
  const { bytes } = paint();
  expect(bytes).not.toMatch(/question-|reply-/);
  expect(isPromptMenuOpen()).toBe(true);
  expectDraft("/");
  expect(terminal.visible().filter((row) => row.includes("new arrival"))).toHaveLength(1);
  paint("\x1b");
  expectDraft("/");
});

test("a queued help panel leaves the conversation intact while filtering suggestions", () => {
  const { root, paint, expectDraft, terminal } = conversation(30);
  paint("/he");
  expectDraft("/he");
  overlayStack.open("help");
  paint("\x7f");
  paint("\x7f");
  expect(isPromptMenuOpen()).toBe(true);
  expectDraft("/");
  expect(root.transientFooter()).toBe(false);

  const frozen = [...terminal.scrollback()];
  endTypingHold();
  paint();
  expect(root.transientFooter()).toBe(true);
  expect(terminal.scrollback()).toEqual(frozen);
  paint("\x1b");
  expect(root.transientFooter()).toBe(false);
  expectDraft("/");
  expect(terminal.scrollback()).toEqual(frozen);
});

test("an overlay without a registered panel does not cover settled rows", () => {
  const { root, paint, expectDraft } = conversation(30);
  const ported = spyOn(panelRegistry, "isPortedOverlay").mockReturnValue(false);
  try {
    overlayStack.open("help");
    paint("/");
    expectDraft("/");
    expect(root.transientFooter()).toBe(false);
  } finally {
    ported.mockRestore();
  }
});

test("a help panel covers settled rows and restores them without advancing scrollback", () => {
  const { root, terminal, paint } = conversation(40);
  const frozen = [...terminal.scrollback()];
  const before = terminal.visible();
  overlayStack.open("help");
  paint();
  expect(root.transientFooter()).toBe(true);
  expect(terminal.visible().join("\n")).not.toContain("reply-39");
  expect(terminal.scrollback()).toEqual(frozen);
  paint("\x1b");
  expect(root.transientFooter()).toBe(false);
  expect(terminal.visible()).toEqual(before);
  expect(terminal.scrollback()).toEqual(frozen);
});

test("a short panel keeps the latest reply directly above it and restores the screen", () => {
  const { root, terminal, paint } = conversation(40);
  const frozen = [...terminal.scrollback()];
  const before = terminal.visible();
  overlayStack.open("effort");
  const { live } = paint();
  expect(root.transientFooter()).toBe(true);
  expect(live.length).toBeLessThan(height - 4);
  const screen = terminal.visible();
  const above = screen.slice(0, height - live.length).filter((row) => row !== "");
  expect(above.at(-1)).toEndWith(" reply-39");
  expect(screen.slice(height - live.length)).toEqual(live.map(plain));
  expect(terminal.scrollback()).toEqual(frozen);
  paint("\x1b");
  expect(root.transientFooter()).toBe(false);
  expect(terminal.visible()).toEqual(before);
  expect(terminal.scrollback()).toEqual(frozen);
});
