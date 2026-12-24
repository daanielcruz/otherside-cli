import { expect, test } from "bun:test";
import type { RecordProviderUsageFn } from "@/engine/session/usage/record-provider-usage.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import { requestWindowDecision } from "../inference.ts";

const output = { kind: "text_delta", text: "synthetic-answer" } as const;
const stop = { kind: "message_stop", stop_reason: "end_turn" } as const;
function attempt(events: ProviderEvent[], cancel = false) {
  const deltas: string[] = [];
  const composedHarness: string[] = [];
  const recorded: Parameters<RecordProviderUsageFn>[] = [];
  const controller = new AbortController();
  let aborted = false;
  const response = requestWindowDecision(
    {
      sessionId: "fixture",
      cwd: "/workspace",
      messages: [
        { role: "system", content: [{ type: "text", text: "instructions" }] },
        { role: "user", content: [{ type: "text", text: "view" }] },
      ],
      async onDelta(text) {
        deltas.push(text);
      },
      signal: controller.signal,
      pin: { route: { provider: "codex", model: "fixture" }, validate() {} },
      record: (...usage) => {
        recorded.push(usage);
      },
    },
    {
      composeMessages(harness, messages) {
        composedHarness.push(harness.combined);
        return messages;
      },
      translateRequest(ctx, messages, tools) {
        expect(ctx.agentic).toBeFalse();
        expect(ctx.parentMessages).toBeUndefined();
        expect(tools).toEqual([]);
        return messages;
      },
      startStreamAttempt() {
        async function* stream() {
          for (const event of events) {
            if (cancel && event.kind === "text_delta") controller.abort();
            yield event;
          }
        }
        return {
          events: stream(),
          abort() {
            aborted = true;
          },
        };
      },
    },
  );
  expect(composedHarness).toEqual(["instructions"]);
  return { response, recorded, deltas, aborted: () => aborted };
}

test("a complete isolated attempt accounts for snapshots once outside the main context", async () => {
  const usage = { kind: "usage", inputTokens: 14, outputTokens: 4 } as const;
  const run = attempt([usage, output, usage, { kind: "usage", outputTokens: 9 }, stop]);
  expect(await run.response).toBe(output.text);
  expect(run.deltas).toEqual([output.text]);
  expect(run.recorded).toEqual([
    [
      "codex",
      "fixture",
      14,
      9,
      0,
      0,
      0,
      { countRequest: true, isSideQuestion: true, estimated: false },
    ],
  ]);
});

test("incomplete, duplicate, reset, refusal and quota never yield runnable content", async () => {
  const streams: ProviderEvent[][] = [
    [output],
    [output, stop, stop],
    [output, stop, output],
    [output, { kind: "stream_reset", attempt: 2, reason: "fixture" }, output, stop],
    [output, { ...stop, refusal: "synthetic" }],
    [
      output,
      {
        kind: "quota_exhausted",
        provider: "codex",
        model: "fixture",
        message: "quota",
        resetEpochMs: null,
      },
      stop,
    ],
  ];
  for (const events of streams) {
    const run = attempt(events);
    await expect(run.response).rejects.toThrow();
    expect(run.recorded).toHaveLength(1);
    expect(JSON.stringify(run.recorded)).not.toContain("synthetic");
  }
});

test("aborted work accounts for late observed usage without exposing the response", async () => {
  const run = attempt([output, { kind: "usage", inputTokens: 12 }, stop], true);
  await expect(run.response).rejects.toThrow();
  expect(run.aborted()).toBeTrue();
  expect(run.deltas).toEqual([]);
  expect(run.recorded[0]?.[2]).toBe(12);
});
