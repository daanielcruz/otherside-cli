import { describe, expect, it } from "bun:test";
import {
  computeInterruptionResult,
  type InterruptionSnapshot,
} from "@/engine/queue/runtime/cancellation.ts";
import {
  INTERRUPT_MARKER,
  INTERRUPT_MESSAGE,
  TOOL_INTERRUPT_MESSAGE,
} from "@/engine/queue/runtime/interruption-text.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";

function baseSnapshot(overrides: Partial<InterruptionSnapshot> = {}): InterruptionSnapshot {
  return {
    entries: [],
    partialText: "",
    committedLen: 0,
    streamingId: null,
    currentTurnUserId: null,
    showFeedback: true,
    partialIdFallback: "p0",
    interruptId: "i0",
    provider: "anthropic",
    model: "claude-opus",
    nowIso: "2026-06-19T00:00:00.000Z",
    ...overrides,
  };
}

describe("computeInterruptionResult", () => {
  it("empty snapshot emits NO assistant/user records, no feedback entry", () => {
    const result = computeInterruptionResult(baseSnapshot());
    expect(result.nextEntries.length).toBe(0);
    expect(result.assistantMessageToPush).toBeNull();
    expect(result.userMessageToPush).toBeNull();
    expect(result.assistantRecordToAppend).toBeNull();
    expect(result.userRecordToAppend).toBeNull();
  });

  it("partial text + no open tool emits assistant message+record", () => {
    const snapshot = baseSnapshot({
      partialText: "hello world",
      streamingId: "a_0_0",
      currentTurnUserId: "u_0",
    });
    const result = computeInterruptionResult(snapshot);
    expect(result.assistantMessageToPush).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "hello world" }],
    });
    expect(result.assistantRecordToAppend).toMatchObject({
      type: "assistant_message",
      content: "hello world",
      provider: "anthropic",
      model: "claude-opus",
    });
    expect(result.userMessageToPush).toEqual({
      role: "user",
      content: [{ type: "text", text: INTERRUPT_MARKER }],
    });
  });

  it("keeps the marker on a line of its own before the next input", () => {
    const result = computeInterruptionResult(
      baseSnapshot({ partialText: "partial", streamingId: "a_0_0", currentTurnUserId: "u_0" }),
    );
    expect(result.userMessageToPush?.content).toEqual([
      { type: "text", text: "[Request interrupted by user]\n" },
    ]);
    expect(result.userRecordToAppend).toMatchObject({
      type: "user_message",
      content: "[Request interrupted by user]\n",
      isMeta: true,
    });
    expect(result.nextEntries.at(-1)).toMatchObject({ kind: "system", text: INTERRUPT_MESSAGE });
  });

  it("open tool blocks assistant emission AND user feedback", () => {
    const openTool: TranscriptEntry = {
      id: "t_42",
      kind: "tool",
      title: "Read",
      text: "running…",
    };
    const snapshot = baseSnapshot({
      entries: [openTool],
      partialText: "partial",
      streamingId: "a_0_0",
      currentTurnUserId: "u_0",
    });
    const result = computeInterruptionResult(snapshot);
    expect(result.assistantMessageToPush).toBeNull();
    expect(result.userMessageToPush).toBeNull();
    expect(result.nextEntries[0]).toMatchObject({
      id: "r_42",
      kind: "tool",
      text: TOOL_INTERRUPT_MESSAGE,
      isError: true,
    });
  });

  it("clamps committedLen to partialText bounds — fully-committed text emits NO partial entry", () => {
    const snapshot = baseSnapshot({
      partialText: "ab",
      committedLen: 999,
      streamingId: "a_0_0",
      currentTurnUserId: "u_0",
    });
    const result = computeInterruptionResult(snapshot);
    expect(result.nextEntries.some((e) => e.kind === "assistant")).toBe(false);
    expect(result.assistantMessageToPush).not.toBeNull();
  });

  it("continuation flag set when committedLen > 0", () => {
    const snapshot = baseSnapshot({
      partialText: "hello world",
      committedLen: 5,
      streamingId: "a_0_0",
      currentTurnUserId: "u_0",
    });
    const result = computeInterruptionResult(snapshot);
    const assistantEntry = result.nextEntries.find((e) => e.kind === "assistant");
    expect(assistantEntry?.continuation).toBe(true);
    expect(assistantEntry?.text).toBe(" world");
  });

  it("showFeedback=false suppresses interrupt-feedback entry", () => {
    const snapshot = baseSnapshot({
      partialText: "x",
      streamingId: "a_0_0",
      currentTurnUserId: "u_0",
      showFeedback: false,
    });
    const result = computeInterruptionResult(snapshot);
    expect(result.nextEntries.some((e) => e.kind === "system")).toBe(false);
    expect(result.userMessageToPush).toBeNull();
  });

  it("preserves partialTextRuns with phase on cancellation and leaves absent phase undefined", () => {
    const withPhase = computeInterruptionResult(
      baseSnapshot({
        partialText: "I will inspect the files",
        partialTextRuns: [{ text: "I will inspect the files", phase: "commentary" }],
        streamingId: "a_0_0",
        currentTurnUserId: "u_0",
      }),
    );
    expect(withPhase.assistantMessageToPush).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "I will inspect the files", phase: "commentary" }],
    });
    expect(withPhase.assistantRecordToAppend).toMatchObject({
      type: "assistant_message",
      content: "I will inspect the files",
      textRuns: [{ text: "I will inspect the files", phase: "commentary" }],
    });

    const withoutPhase = computeInterruptionResult(
      baseSnapshot({
        partialText: "Unphased partial",
        partialTextRuns: [{ text: "Unphased partial" }],
        streamingId: "a_0_0",
        currentTurnUserId: "u_0",
      }),
    );
    expect(withoutPhase.assistantMessageToPush).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "Unphased partial" }],
    });
    expect(
      (withoutPhase.assistantMessageToPush?.content[0] as { phase?: unknown })?.phase,
    ).toBeUndefined();
  });
});
