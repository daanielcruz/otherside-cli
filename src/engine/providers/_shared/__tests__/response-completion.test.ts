import { describe, expect, test } from "bun:test";
import { translateResponseCodex } from "@/engine/providers/codex/stream.ts";
import { translateResponseGrok } from "@/engine/providers/xai/translate.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";

const call = {
  type: "function_call",
  id: "item-read",
  call_id: "call-read",
  name: "Read",
  arguments: JSON.stringify({ file_path: "/workspace/fixture.txt" }),
  status: "completed",
};

async function* stream(events: readonly object[]): AsyncIterable<Uint8Array> {
  for (const event of events) {
    yield new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  }
}

for (const [provider, translate] of [
  ["codex", translateResponseCodex],
  ["xai", translateResponseGrok],
] as const) {
  describe(`${provider} completed output`, () => {
    async function collect(events: readonly object[]): Promise<ProviderEvent[]> {
      return Array.fromAsync(translate(stream(events)));
    }

    test("recovers a function call carried only in the completed response", async () => {
      const events = await collect([
        { type: "response.created", response: { id: "response-fixture" } },
        { type: "response.output_text.delta", item_id: "preamble", delta: "I will read the file." },
        { type: "response.completed", response: { output: [call] } },
      ]);
      expect(events.filter((event) => event.kind === "tool_call_complete")).toEqual([
        {
          kind: "tool_call_complete",
          id: "call-read",
          name: "Read",
          input: { file_path: "/workspace/fixture.txt" },
        },
      ]);
      expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
    });

    test("does not repeat a function call already delivered before completion", async () => {
      const events = await collect([
        { type: "response.output_item.added", item: { ...call, arguments: "" } },
        { type: "response.function_call_arguments.delta", item_id: call.id, delta: call.arguments },
        { type: "response.output_item.done", item: call },
        { type: "response.completed", response: { output: [call] } },
      ]);
      expect(events.filter((event) => event.kind === "tool_call_start")).toHaveLength(1);
      expect(events.filter((event) => event.kind === "tool_call_complete")).toHaveLength(1);
    });

    test("deduplicates repeated item completion events", async () => {
      const events = await collect([
        { type: "response.output_item.done", item: call },
        { type: "response.output_item.done", item: call },
        { type: "response.completed", response: { output: [call] } },
      ]);
      expect(events.filter((event) => event.kind === "tool_call_complete")).toHaveLength(1);
    });

    test("deduplicates by call identity when an item id is absent from one event", async () => {
      const events = await collect([
        { type: "response.output_item.done", item: { ...call, id: undefined } },
        { type: "response.completed", response: { output: [call] } },
      ]);
      expect(events.filter((event) => event.kind === "tool_call_complete")).toHaveLength(1);
    });

    test("uses final arguments when no argument delta arrived", async () => {
      const events = await collect([
        { type: "response.output_item.added", item: { ...call, arguments: "" } },
        { type: "response.output_item.done", item: call },
        { type: "response.completed", response: { output: [call] } },
      ]);
      expect(events.find((event) => event.kind === "tool_call_complete")).toEqual({
        kind: "tool_call_complete",
        id: "call-read",
        name: "Read",
        input: { file_path: "/workspace/fixture.txt" },
      });
    });

    test("does not repeat text supplied by item completion", async () => {
      const message = {
        type: "message",
        id: "message-fixture",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done." }],
      };
      const events = await collect([
        { type: "response.output_item.done", item: message },
        { type: "response.completed", response: { output: [message] } },
      ]);
      expect(events.filter((event) => event.kind === "text_delta")).toEqual([
        { kind: "text_delta", text: "Done.", itemId: "message-fixture" },
      ]);
    });

    test("carries the phase and identity of each streamed assistant item", async () => {
      const events = await collect([
        {
          type: "response.output_item.added",
          item: { type: "message", id: "progress", phase: "commentary" },
        },
        { type: "response.output_text.delta", item_id: "progress", delta: "Working." },
        {
          type: "response.output_item.added",
          item: { type: "message", id: "answer", phase: "final_answer" },
        },
        { type: "response.output_text.delta", item_id: "answer", delta: "Done." },
        { type: "response.completed", response: { output: [] } },
      ]);
      expect(events.filter((event) => event.kind === "text_delta")).toEqual([
        { kind: "text_delta", text: "Working.", itemId: "progress", phase: "commentary" },
        { kind: "text_delta", text: "Done.", itemId: "answer", phase: "final_answer" },
      ]);
    });

    test("publishes a phase that becomes known only after text deltas", async () => {
      const events = await collect([
        { type: "response.output_text.delta", item_id: "progress", delta: "Working." },
        {
          type: "response.output_item.done",
          item: {
            type: "message",
            id: "progress",
            phase: "partial_answer",
            content: [{ type: "output_text", text: "Working." }],
          },
        },
        { type: "response.completed", response: { output: [] } },
      ]);
      expect(events.filter((event) => event.kind === "text_delta")).toEqual([
        { kind: "text_delta", text: "Working.", itemId: "progress" },
      ]);
      expect(events).toContainEqual({
        kind: "text_phase",
        itemId: "progress",
        phase: "partial_answer",
      });
    });

    test("accepts final phase metadata without repeating an already completed message", async () => {
      const message = {
        type: "message",
        id: "progress",
        status: "completed",
        content: [{ type: "output_text", text: "Working." }],
      };
      const events = await collect([
        { type: "response.output_item.done", item: message },
        { type: "response.completed", response: { output: [{ ...message, phase: "commentary" }] } },
      ]);
      expect(events.filter((event) => event.kind === "text_delta")).toEqual([
        { kind: "text_delta", text: "Working.", itemId: "progress" },
      ]);
      expect(events).toContainEqual({
        kind: "text_phase",
        itemId: "progress",
        phase: "commentary",
      });
    });

    test("does not invent a phase for an item without recognized metadata", async () => {
      const events = await collect([
        {
          type: "response.output_item.added",
          item: { type: "message", id: "answer", phase: "unknown_phase" },
        },
        { type: "response.output_text.delta", item_id: "answer", delta: "I will continue." },
        { type: "response.completed", response: { output: [] } },
      ]);
      expect(events.filter((event) => event.kind === "text_delta")).toEqual([
        { kind: "text_delta", text: "I will continue.", itemId: "answer" },
      ]);
    });

    test("does not promote an unfinished aggregate tool to executable work", async () => {
      const events = await collect([
        { type: "response.completed", response: { output: [{ ...call, status: "in_progress" }] } },
      ]);
      expect(events.some((event) => event.kind === "tool_call_complete")).toBe(false);
    });

    test("keeps a genuine text-only completed response terminal", async () => {
      const events = await collect([
        {
          type: "response.output_text.delta",
          item_id: "message-fixture",
          delta: "I will explain the next steps.",
        },
        { type: "response.completed", response: { output: [] } },
      ]);
      expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
      expect(events.some((event) => event.kind === "tool_call_complete")).toBe(false);
    });
  });
}
