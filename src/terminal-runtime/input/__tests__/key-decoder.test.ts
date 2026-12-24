import { describe, expect, it } from "bun:test";
import {
  decodeTerminalInput,
  FRESH_INPUT_DECODE_STATE,
} from "@/terminal-runtime/input/key-decoder.ts";
import { PASTE_END, PASTE_START } from "@/terminal-runtime/terminal/control-sequences.ts";

describe("terminal input decoding", () => {
  it("emits text keys, focus changes, and atomic pastes", () => {
    const [textEvents] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, "A");
    expect(textEvents).toEqual([
      expect.objectContaining({ kind: "key", name: "a", shift: true, sequence: "A" }),
    ]);

    const [focusEvents] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, "\x1b[I\x1b[O");
    expect(focusEvents).toEqual([
      { kind: "focus", focused: true },
      { kind: "focus", focused: false },
    ]);

    const [pasteEvents] = decodeTerminalInput(
      FRESH_INPUT_DECODE_STATE,
      `${PASTE_START}line one\nline two${PASTE_END}`,
    );
    expect(pasteEvents).toEqual([
      expect.objectContaining({
        kind: "key",
        isPasted: true,
        name: "",
        sequence: "line one\nline two",
      }),
    ]);
  });

  it("decodes a reported Shift+Return as a modified return", () => {
    for (const sequence of ["\x1b[13;2u", "\x1b[27;2;13~"]) {
      const [events] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, sequence);
      expect(events).toEqual([
        expect.objectContaining({ kind: "key", name: "return", shift: true, sequence }),
      ]);
    }
  });

  it("retains split control input and drains a lone escape", () => {
    const [partialEvents, partialState] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, "\x1b[");
    expect(partialEvents).toEqual([]);
    expect(partialState.pending).toBe("\x1b[");

    const [arrowEvents, completeState] = decodeTerminalInput(partialState, "A");
    expect(arrowEvents).toEqual([
      expect.objectContaining({ kind: "key", name: "up", sequence: "\x1b[A" }),
    ]);
    expect(completeState.pending).toBe("");

    const [, escapeState] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, "\x1b");
    const [escapeEvents] = decodeTerminalInput(escapeState, null);
    expect(escapeEvents).toEqual([
      expect.objectContaining({ kind: "key", name: "escape", sequence: "\x1b" }),
    ]);
  });

  it("separates a version report split at any byte from keys on both sides", () => {
    const reply = "\x1bP>|tmux 3.6a\x1b\\";
    for (let split = 1; split < reply.length; split++) {
      const versions: string[] = [];
      const listen = (version: string) => versions.push(version);
      const [first, state] = decodeTerminalInput(
        FRESH_INPUT_DECODE_STATE,
        Buffer.from("x" + reply.slice(0, split)),
        listen,
      );
      expect(versions).toEqual([]);
      expect(first).toEqual([expect.objectContaining({ kind: "key", sequence: "x" })]);
      const [last, final] = decodeTerminalInput(state, reply.slice(split) + "\x1b[Ay", listen);
      expect(versions).toEqual(["tmux 3.6a"]);
      expect(last).toEqual([
        expect.objectContaining({ kind: "key", name: "up" }),
        expect.objectContaining({ kind: "key", sequence: "y" }),
      ]);
      expect(final.pending).toBe("");
    }
  });

  it("never claims pasted, unterminated or BEL-terminated input as a version", () => {
    const versions: string[] = [];
    const listen = (version: string) => versions.push(version);
    const body = "\x1bP>|tmux 3.6a";
    const [, paste] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, PASTE_START + body, listen);
    const [pasted] = decodeTerminalInput(paste, "\x1b\\" + PASTE_END, listen);
    expect(pasted).toEqual([
      expect.objectContaining({ isPasted: true, sequence: body + "\x1b\\" }),
    ]);
    const [ignored] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, body + "\x07", listen);
    expect(ignored).toEqual([]);
    const [, partial] = decodeTerminalInput(FRESH_INPUT_DECODE_STATE, body, listen);
    decodeTerminalInput(partial, null, listen);
    expect(versions).toEqual([]);
  });

  it("swallows terminal query replies that have no active request owner", () => {
    const replies = [
      "\x1b[?2026;1$y",
      "\x1b[?997;1n",
      "\x1b[?1;2c",
      "\x1b[>1;2c",
      "\x1b[?3u",
      "\x1b[?17;8R",
      "\x1b]11;rgb:ffff/ffff/ffff\x07",
      "\x1bP>|xterm.js(5.5.0)\x1b\\",
    ];

    for (const reply of replies) {
      expect(decodeTerminalInput(FRESH_INPUT_DECODE_STATE, reply)[0]).toEqual([]);
    }
  });
});
