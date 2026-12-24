import { expect, it } from "bun:test";
import { consumeForkStream } from "@/engine/background/subagents/fork/stream-consumer.ts";
import type { SidechainRecord } from "@/engine/background/subagents/fork/types.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { ForkEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

it("retains a finalized fork answer while keeping its incomplete-response warning display-only", async () => {
  const records: SidechainRecord[] = [];
  const warning = "API Error: Connection lost mid-response. The response above may be incomplete.";
  async function* events(): AsyncIterable<ProviderEvent> {
    yield { kind: "text_delta", text: "Retained fork answer." };
    yield { kind: "message_stop", stop_reason: "stop" };
    yield {
      kind: "error",
      error: warning,
      meta: {
        source: "transport",
        errorClass: "api-retryable-exhausted",
        modal: false,
        retryable: false,
        title: "API error",
        summary: warning,
        rawDetail: warning,
        displayText: warning,
        truncatedAfterOutput: true,
        actions: [],
      },
    };
  }
  const outcome = await consumeForkStream({
    stream: events(),
    ctx: { provider: "anthropic", model: "fixture-model" } as RequestContext,
    forkId: "partial-fork",
    parentRef: {},
    emit: () => {},
    appendSidechainRecord: (record) => records.push(record),
    finish: async (_event, result) => result,
  });
  expect(outcome.kind).toBe("finished");
  if (outcome.kind !== "finished") throw new Error("Expected finalized fork");
  expect(outcome.result.output).toBe("Retained fork answer.");
  expect(outcome.result.isError).toBe(true);
  expect(outcome.result.requestError?.meta?.truncatedAfterOutput).toBe(true);
  expect(records.at(-1)).toMatchObject({ type: "api_error", truncatedAfterOutput: true });
  const wire = JSON.stringify(sessionRecordsToMessages(records));
  expect(wire).toContain("Retained fork answer.");
  expect(wire).not.toContain(warning);
});

it("keeps the fork's latest context snapshot separate from its billed usage", async () => {
  const emitted: ForkEvent[] = [];
  async function* events(): AsyncIterable<ProviderEvent> {
    yield { kind: "usage", inputTokens: 190_000, outputTokens: 10_000, contextTokens: 50_000 };
    yield { kind: "usage", contextTokens: 40_000 };
    yield { kind: "usage", outputTokens: 10_000 };
    yield { kind: "usage", contextTokens: null };
    yield { kind: "usage", outputTokens: 10_000 };
    yield { kind: "usage", contextTokens: 0 };
    yield { kind: "message_stop", stop_reason: "stop" };
  }
  const outcome = await consumeForkStream({
    stream: events(),
    ctx: {
      provider: "anthropic",
      model: "claude-sonnet-5-5",
      effort: null,
      permissionMode: "default",
      sessionId: "session",
      cwd: "/workspace",
    },
    forkId: "child",
    parentRef: { parentToolCallId: "parent" },
    emit: (event) => emitted.push(event),
    finish: async (_event, result) => result,
    appendSidechainRecord: () => {},
  });
  expect(outcome.kind).toBe("ready");
  if (outcome.kind !== "ready") throw new Error("fork stream failed");
  expect(outcome.usage).toEqual({
    inputTokens: 190_000,
    outputTokens: 10_000,
    thoughtTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: 0,
    contextTokens: 0,
  });
  const usageEvents = emitted.filter((event) => event.kind === "fork_usage");
  expect(usageEvents.map((event) => event.contextTokens)).toEqual([
    50_000,
    40_000,
    40_000,
    null,
    null,
    0,
  ]);
  for (const event of usageEvents) {
    expect(event.inputTokens + event.outputTokens).toBe(200_000);
    expect(event.forkId).toBe("child");
    expect(event.parentToolCallId).toBe("parent");
    expect(event.isSnapshot).toBe(true);
  }
});

it("ignores serverHandled tool_call_complete events from being pushed to client toolCalls", async () => {
  async function* serverHandledEvents(): AsyncIterable<ProviderEvent> {
    yield {
      kind: "tool_call_complete",
      id: "ws-1",
      name: "WebSearch",
      input: { query: "grok docs", elapsed_ms: 100, durationSeconds: 0.1 },
      serverHandled: true,
    };
    yield {
      kind: "tool_call_complete",
      id: "read-1",
      name: "Read",
      input: { file_path: "foo.txt" },
    };
    yield { kind: "message_stop", stop_reason: "tool_use" };
  }

  const outcome = await consumeForkStream({
    stream: serverHandledEvents(),
    ctx: {} as RequestContext,
    forkId: "fork-2",
    parentRef: {},
    emit: () => {},
    finish: async (_event, result) => result,
    appendSidechainRecord: () => {},
  });

  expect(outcome.kind).toBe("ready");
  if (outcome.kind === "ready") {
    expect(outcome.toolCalls).toEqual([
      { id: "read-1", name: "Read", input: { file_path: "foo.txt" } },
    ]);
  }
});

it("keeps hosted search results for history and emits fork transcript events without client dispatch", async () => {
  const input = { source: "x", query: "release" };
  const serverResult = {
    content: '{"source":"x","citations":[{"url":"https://x.com/example/status/12345"}]}',
    isError: false,
  };
  async function* events(): AsyncIterable<ProviderEvent> {
    yield {
      kind: "tool_call_complete",
      id: "xs-1",
      name: "WebSearch",
      input,
      serverHandled: true,
      serverResult,
    };
    yield { kind: "turn_notice", text: "Search is web-only.", level: "notice" };
    yield { kind: "message_stop", stop_reason: "stop" };
  }
  const emitted: ForkEvent[] = [];
  const outcome = await consumeForkStream({
    stream: events(),
    ctx: {} as RequestContext,
    forkId: "fork-search",
    parentRef: {},
    emit: (event) => emitted.push(event),
    finish: async (_event, result) => result,
    appendSidechainRecord: () => {},
  });
  expect(outcome.kind).toBe("ready");
  if (outcome.kind !== "ready") throw new Error("Expected completed fork stream");
  expect(outcome.toolCalls).toEqual([]);
  expect(outcome.hostedTools).toEqual([
    { id: "xs-1", name: "WebSearch", input, result: serverResult },
  ]);
  expect(emitted).toEqual([
    {
      kind: "fork_tool_dispatch_start",
      forkId: "fork-search",
      toolCallId: "xs-1",
      toolName: "WebSearch",
      input,
    },
    {
      kind: "fork_tool_dispatch_complete",
      forkId: "fork-search",
      toolCallId: "xs-1",
      toolName: "WebSearch",
      ...serverResult,
    },
    { kind: "turn_notice", text: "Search is web-only.", level: "notice", forkId: "fork-search" },
  ]);
});

it("accumulates fork textRuns across items and updates phase on late text_phase", async () => {
  async function* phasedEvents(): AsyncIterable<ProviderEvent> {
    yield { kind: "text_delta", text: "Planning step. ", itemId: "item_1" };
    yield { kind: "text_phase", itemId: "item_1", phase: "commentary" };
    yield {
      kind: "text_delta",
      text: "Final deliverable.",
      itemId: "item_2",
      phase: "final_answer",
    };
    yield { kind: "message_stop", stop_reason: "stop" };
  }

  const outcome = await consumeForkStream({
    stream: phasedEvents(),
    ctx: {} as RequestContext,
    forkId: "fork-phase",
    parentRef: {},
    emit: () => {},
    finish: async (_event, result) => result,
    appendSidechainRecord: () => {},
  });

  expect(outcome.kind).toBe("ready");
  if (outcome.kind === "ready") {
    expect(outcome.text).toBe("Planning step. Final deliverable.");
    expect(outcome.textRuns).toEqual([
      { text: "Planning step. ", phase: "commentary" },
      { text: "Final deliverable.", phase: "final_answer" },
    ]);
  }
});
