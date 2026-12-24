import { describe, expect, test } from "bun:test";
import { config } from "@/engine/providers/xai/config.ts";
import { translateRequestGrok, translateResponseGrok } from "@/engine/providers/xai/translate.ts";
import type { SessionRecord } from "@/engine/session/record/schema.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

type Completion = Extract<ProviderEvent, { kind: "tool_call_complete" }>;
function stream(events: object[]): AsyncIterable<Uint8Array> {
  return (async function* () {
    for (const event of events)
      yield new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
  })();
}
async function decode(events: object[]): Promise<ProviderEvent[]> {
  return Array.fromAsync(translateResponseGrok(stream(events)));
}
function context(): RequestContext {
  return {
    provider: "xai",
    model: "grok-4.7",
    effort: "high",
    permissionMode: "default",
    sessionId: crypto.randomUUID(),
    cwd: "/workspace",
  };
}
function completions(events: ProviderEvent[]): Completion[] {
  return events.filter((event): event is Completion => event.kind === "tool_call_complete");
}
function result(event: Completion): Record<string, unknown> {
  return JSON.parse(event.serverResult!.content);
}
const xUrl = "https://x.com/example/status/12345";
const webUrl = "https://docs.example.com/search";

describe("hosted search streams", () => {
  test.each([
    ["web then text", ["web", "text"]],
    ["X then text", ["x", "text"]],
    ["native X then text", ["native-x", "text"]],
    ["repeated web searches and text", ["web", "text", "web", "text"]],
    ["web and X then text", ["web", "x", "text"]],
    ["interleaved searches and text", ["web", "text", "x", "text"]],
    ["late-only citations", ["web", "text"]],
  ] as const)("starts and settles %s before the response ledger", async (_label, sequence) => {
    const expected: string[] = [];
    const emitted: string[] = [];
    const final: Completion[] = [];
    let index = 0;
    async function* scripted() {
      yield* stream([{ type: "response.created" }]);
      for (const step of sequence) {
        index += 1;
        const id = `item-${index}`;
        if (step === "text") {
          expected.push(`text:${id}`);
          yield* stream([{ type: "response.output_text.delta", item_id: id, delta: "Answer." }]);
          continue;
        }
        const item = {
          id,
          type:
            step === "web"
              ? "web_search_call"
              : step === "native-x"
                ? "x_search_call"
                : "custom_tool_call",
          ...(step !== "x"
            ? { action: { type: "search", query: "release notes" } }
            : { name: "x_keyword_search", input: "" }),
        };
        expected.push(`start:${id}`);
        yield* stream([{ type: "response.output_item.added", item }]);
        expect(emitted).toEqual(expected);
        if (step === "x") {
          yield* stream([
            {
              type: "response.custom_tool_call_input.delta",
              item_id: id,
              delta: '{"query":"release notes"}',
            },
          ]);
        }
        expected.push(`settle:${id}`);
        yield* stream([
          { type: "response.output_item.done", item: { ...item, status: "completed" } },
        ]);
        expect(emitted).toEqual(expected);
        expect(final).toHaveLength(0);
      }
      yield* stream([{ type: "response.completed", response: { citations: [webUrl, xUrl] } }]);
    }
    for await (const event of translateResponseGrok(scripted())) {
      if (event.kind === "tool_call_start") {
        expect(event.serverHandled).toBe(true);
        emitted.push(`start:${event.id}`);
      } else if (event.kind === "tool_call_input_delta" && event.provisional?.result) {
        expect(event.provisional.input).toMatchObject({ query: "release notes" });
        emitted.push(`settle:${event.id}`);
      } else if (event.kind === "text_delta") {
        emitted.push(`text:${event.itemId}`);
      } else if (event.kind === "tool_call_complete") final.push(event);
    }
    expect(emitted).toEqual(expected);
    const citations = final.flatMap((event) => result(event).citations as { url: string }[]);
    expect(citations.map((entry) => entry.url).sort()).toEqual([webUrl, xUrl].sort());
  });

  test.each([
    "web_search_call",
    "x_search_call",
  ])("starts %s on its first identifying progress event without an added item", async (type) => {
    const events = await decode([
      { type: `response.${type}.in_progress`, item_id: "search" },
      { type: "response.output_text.delta", delta: "Following text" },
      { type: "response.output_item.done", item: { id: "search", type, status: "completed" } },
      { type: "response.completed" },
    ]);
    expect(events[0]).toMatchObject({ kind: "tool_call_start", id: "search", serverHandled: true });
    expect(events[1]).toMatchObject({ kind: "text_delta" });
    expect(events.filter((event) => event.kind === "tool_call_start")).toHaveLength(1);
  });

  test("raises a failed search before any answer or terminal completion", async () => {
    const seen: ProviderEvent[] = [];
    await expect(
      (async () => {
        for await (const event of translateResponseGrok(
          stream([
            { type: "response.output_item.added", item: { type: "web_search_call", id: "failed" } },
            {
              type: "response.output_item.done",
              item: {
                type: "web_search_call",
                id: "failed",
                status: "failed",
                error: { message: "Search failed" },
              },
            },
            { type: "response.output_text.delta", delta: "Must not appear" },
            { type: "response.completed" },
          ]),
        ))
          seen.push(event);
      })(),
    ).rejects.toThrow("Search failed");
    expect(seen.find((event) => event.kind === "tool_call_start")).toMatchObject({
      serverHandled: true,
    });
    expect(seen.find((event) => event.kind === "tool_call_input_delta")).toMatchObject({
      provisional: { result: { isError: true } },
    });
    expect(
      seen.some((event) => event.kind === "tool_call_complete" || event.kind === "text_delta"),
    ).toBe(false);
  });
  test.each([
    "x_keyword_search",
    "x_semantic_search",
    "x_user_search",
    "x_thread_fetch",
  ])("treats %s as hosted X search", async (name) => {
    const item = {
      type: "custom_tool_call",
      id: "xs-1",
      call_id: "backend-1",
      name,
      input: '{"query":"release notes from:example"}',
      status: "completed",
    };
    const events = await decode([
      { type: "response.output_item.added", item: { ...item, input: "", status: "in_progress" } },
      { type: "response.custom_tool_call_input.done", item_id: item.id, input: item.input },
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { citations: [xUrl] } },
    ]);
    expect(events.filter((event) => event.kind === "tool_call_start")).toMatchObject([
      { kind: "tool_call_start", id: "xs-1", name: "WebSearch" },
    ]);
    expect(completions(events)).toHaveLength(1);
    expect(completions(events)[0]).toMatchObject({
      id: "xs-1",
      name: "WebSearch",
      serverHandled: true,
      input: { source: "x", query: "release notes from:example", hostedCall: item },
      serverResult: { isError: false },
    });
    expect(result(completions(events)[0]!)).toMatchObject({
      source: "x",
      citations: [{ url: xUrl }],
    });
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  test.each([
    "web_search_call",
    "x_search_call",
  ])("keeps action.sources and their result count on %s", async (type) => {
    const source = type === "web_search_call" ? "web" : "x";
    const item = {
      type,
      id: "search-1",
      action: {
        type: "search",
        query: "release notes",
        sources: [
          { type: "url", title: "Release notes", url: webUrl },
          { type: "url", title: "Post", url: xUrl },
        ],
      },
    };
    const events = await decode([
      { type: "response.output_item.done", item },
      { type: "response.completed" },
    ]);
    const complete = completions(events)[0]!;
    expect(complete.input).toMatchObject({ query: "release notes", source });
    expect(result(complete)).toMatchObject({
      resultCount: 2,
      citations: [
        { title: "Release notes", url: webUrl },
        { title: "Post", url: xUrl },
      ],
    });
  });

  test("deduplicates citations from annotation events, message items and terminal citations", async () => {
    const annotation = {
      type: "url_citation",
      url: xUrl,
      title: "1",
      start_index: 3,
      end_index: 8,
    };
    const item = {
      type: "custom_tool_call",
      id: "xs-1",
      name: "x_keyword_search",
      input: '{"query":"release"}',
      status: "completed",
    };
    const events = await decode([
      { type: "response.output_item.done", item },
      { type: "response.output_text.delta", item_id: "answer", delta: "Found it." },
      { type: "response.output_text.annotation.added", annotation },
      {
        type: "response.output_item.done",
        item: {
          id: "answer",
          type: "message",
          content: [{ type: "output_text", text: "Found it.", annotations: [annotation] }],
        },
      },
      { type: "response.completed", response: { citations: [xUrl, xUrl] } },
    ]);
    expect(events.filter((event) => event.kind === "text_delta")).toEqual([
      { kind: "text_delta", itemId: "answer", text: "Found it." },
    ]);
    expect(result(completions(events)[0]!)).toMatchObject({
      citations: [{ url: xUrl, title: "1", start_index: 3, end_index: 8 }],
    });
    expect(result(completions(events)[0]!).resultCount).toBeUndefined();
  });

  test("recovers hosted calls from terminal output without duplicates", async () => {
    const item = {
      type: "custom_tool_call",
      id: "xs-1",
      name: "x_semantic_search",
      input: '{"query":"release"}',
      status: "completed",
    };
    const events = await decode([
      { type: "response.completed", response: { output: [item], citations: [xUrl] } },
    ]);
    expect(completions(events)).toHaveLength(1);
    expect(completions(events)[0]!.input).toMatchObject({ source: "x", query: "release" });
  });

  test("preserves a streamed custom search input when the done item omits it", async () => {
    const item = { type: "custom_tool_call", id: "xs-1", name: "x_keyword_search", input: "" };
    const events = await decode([
      { type: "response.output_item.added", item },
      {
        type: "response.custom_tool_call_input.delta",
        item_id: "xs-1",
        delta: '{"query":"release"}',
      },
      { type: "response.output_item.done", item },
      { type: "response.completed" },
    ]);
    expect(completions(events)[0]!.input).toMatchObject({ query: "release", source: "x" });
  });

  test("keeps the initial query when a completed search omits its action", async () => {
    const events = await decode([
      {
        type: "response.output_item.added",
        item: {
          type: "web_search_call",
          id: "ws-1",
          action: { type: "search", query: "release notes" },
        },
      },
      {
        type: "response.output_item.done",
        item: { type: "web_search_call", id: "ws-1", status: "completed" },
      },
      { type: "response.completed" },
    ]);
    expect(completions(events)[0]!.input).toMatchObject({ query: "release notes" });
  });

  test("retains every source when web search returns X URLs", async () => {
    const events = await decode([
      {
        type: "response.output_item.done",
        item: { type: "web_search_call", id: "ws-1", action: { type: "search", query: "release" } },
      },
      {
        type: "response.completed",
        response: { citations: [webUrl, xUrl, "javascript:alert(1)"] },
      },
    ]);
    expect(result(completions(events)[0]!).citations).toEqual([{ url: webUrl }, { url: xUrl }]);
  });

  test.each([
    "user",
    "tool",
  ] as const)("replays hosted items and source text without function echoes from %s results", async (role) => {
    const item = {
      type: "custom_tool_call",
      id: "xs-1",
      name: "x_keyword_search",
      input: '{"query":"release"}',
      status: "completed",
    };
    const events = await decode([
      { type: "response.output_item.done", item },
      { type: "response.completed", response: { citations: [xUrl] } },
    ]);
    const complete = completions(events)[0]!;
    const records: SessionRecord[] = [
      {
        type: "tool_call",
        ts: "2026-01-01T00:00:00Z",
        call_id: complete.id,
        tool_name: complete.name,
        args: complete.input,
      },
      {
        type: "tool_result",
        ts: "2026-01-01T00:00:01Z",
        call_id: complete.id,
        result: complete.serverResult!.content,
        is_error: false,
      },
    ];
    const messages = sessionRecordsToMessages(records);
    messages[1]!.role = role;
    const body = translateRequestGrok(context(), messages, []) as {
      input: Record<string, unknown>[];
    };
    expect(body.input.filter((entry) => entry.type === "custom_tool_call")).toEqual([item]);
    expect(
      body.input.some(
        (entry) => entry.type === "function_call" || entry.type === "function_call_output",
      ),
    ).toBe(false);
    expect(JSON.stringify(body.input)).toContain(xUrl);
    expect(JSON.stringify(messages)).toContain(xUrl);
  });

  test("does not count hosted searches as pending client tools", async () => {
    const events = await decode([
      {
        type: "response.output_item.done",
        item: {
          type: "custom_tool_call",
          id: "xs-1",
          name: "x_user_search",
          input: '{"query":"example"}',
        },
      },
      {
        type: "response.output_item.done",
        item: {
          type: "function_call",
          id: "read-item",
          call_id: "read-1",
          name: "Read",
          arguments: '{"file_path":"/workspace/file"}',
        },
      },
      { type: "response.completed" },
    ]);
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
    expect(completions(events).filter((event) => !event.serverHandled)).toHaveLength(1);
  });
});

describe("hosted search failures", () => {
  test("degrades after a streamed X entitlement error and completes the turn", async () => {
    const ctx = context();
    const bodies: string[] = [];
    const events: ProviderEvent[] = [];
    for await (const event of streamWithRetry(
      ctx,
      {
        recoverableError: config.recoverableError!,
        startStreamAttempt: (_ctx, body) => {
          bodies.push(JSON.stringify(body));
          const events =
            bodies.length === 1
              ? [
                  {
                    type: "response.output_item.done",
                    item: {
                      type: "custom_tool_call",
                      id: "xs-1",
                      name: "x_search",
                      error: { message: "X search is not enabled for this account" },
                    },
                  },
                ]
              : [
                  { type: "response.output_text.delta", delta: "Web answer" },
                  { type: "response.completed" },
                ];
          return { events: translateResponseGrok(stream(events)), abort() {} };
        },
      },
      () => translateRequestGrok(ctx, [], [{ name: "Read" }]),
    ))
      events.push(event);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toContain('"type":"x_search"');
    expect(bodies[1]).not.toContain('"type":"x_search"');
    expect(events.filter((event) => event.kind === "retry_status")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  test("classifies a search refusal under xAI content rules", async () => {
    try {
      await decode([
        {
          type: "response.output_item.done",
          item: {
            type: "custom_tool_call",
            id: "xs-1",
            name: "x_search",
            error: { message: "Content violates usage guidelines." },
          },
        },
      ]);
      throw new Error("Expected search refusal");
    } catch (error) {
      expect(
        classifyProviderError(error, { provider: "xai", model: "grok-4.7", attempt: 1 }),
      ).toMatchObject({
        kind: "fail",
        failure: "rejected",
        message: "content filtered: X search: Content violates usage guidelines.",
      });
    }
  });
});
