import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { StreamRunner } from "@/engine/transport/_infra/classify/retry.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import {
  currentWait,
  interruptedWaitText,
  reportAttemptProgress,
  subscribeWaits,
  type TurnWait,
  takeInterruptedWait,
  WAIT_REFRESH_MS,
} from "@/engine/transport/_infra/classify/waiting.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();

/** One review of the wait runs every second. */
const REVIEW_MS = 1_100;

// The wait's reviews and the retry delay run on a fake clock; the request itself
// runs on the real event loop, which `settle` lets through.
beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

function requestContext(sessionId: string, abortSignal?: AbortSignal): RequestContext {
  return {
    provider: "antigravity",
    model: "gemini-4-carbon",
    sessionId,
    ...(abortSignal ? { abortSignal } : {}),
  } as RequestContext;
}

/** A provider whose attempts run `script`, each able to wait on `gate` before going on. */
function scriptedRunner(
  script: (attempt: number, ctx: RequestContext) => AsyncIterable<ProviderEvent>,
): StreamRunner {
  let attempt = 0;
  return {
    startStreamAttempt: (ctx) => {
      attempt += 1;
      return { events: script(attempt, ctx), abort: () => {} };
    },
    recoverableError: () => ({ kind: "retry", delayMs: 3_000, maxAttempts: 4 }),
  };
}

function gate(): { open: () => void; wait: Promise<void> } {
  let open = () => {};
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, wait };
}

/** Lets the request run as far as it can without the clock moving. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** Moves the clock by `ms`, firing every timer due on the way, and lets the request react. */
async function advance(ms: number): Promise<void> {
  jest.advanceTimersByTime(ms);
  await settle();
}

/** Lets the request start, moves the clock past `ms` and lets the next review see it. */
async function passTime(ms: number): Promise<void> {
  await settle();
  jest.setSystemTime(new Date(Date.now() + ms));
  await advance(REVIEW_MS);
}

function published(sessionId: string): { waits: (TurnWait | undefined)[]; stop: () => void } {
  const waits: (TurnWait | undefined)[] = [];
  const stop = subscribeWaits((changed) => {
    if (changed === sessionId) waits.push(currentWait(sessionId));
  });
  return { waits, stop };
}

describe("the wait a main request is in", () => {
  it("names the wait for a first response once it passes two seconds, and clears it when data comes", async () => {
    const sessionId = "wait-first-response";
    const reply = gate();
    const runner = scriptedRunner(async function* () {
      await reply.wait;
      yield { kind: "text_delta", text: "Hello" };
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    const events = Array.fromAsync(
      streamWithRetry(requestContext(sessionId), runner, {}, { reportWaiting: true }),
    );
    await settle();
    await advance(REVIEW_MS);
    expect(currentWait(sessionId)).toBeUndefined();
    await passTime(45_000);
    expect(currentWait(sessionId)).toMatchObject({
      phase: "awaiting_response",
      provider: "antigravity",
      model: "gemini-4-carbon",
      message: expect.stringMatching(/^Waiting for Gemini 4 Carbon to start answering: 4[5-7]s\.$/),
    });
    reply.open();
    await events;
    expect(currentWait(sessionId)).toBeUndefined();
  });

  it("tells an upload from the wait that follows it when the transport reports both", async () => {
    const sessionId = "wait-upload";
    const uploaded = gate();
    const runner = scriptedRunner(async function* (_attempt, ctx) {
      reportAttemptProgress(ctx, "sending");
      await uploaded.wait;
      reportAttemptProgress(ctx, "sent");
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    const events = Array.fromAsync(
      streamWithRetry(requestContext(sessionId), runner, {}, { reportWaiting: true }),
    );
    await passTime(5_000);
    expect(currentWait(sessionId)?.phase).toBe("sending");
    uploaded.open();
    await events;
    expect(currentWait(sessionId)).toBeUndefined();
  });

  it("says what had arrived when a started reply goes quiet", async () => {
    const sessionId = "wait-stalled";
    const more = gate();
    const runner = scriptedRunner(async function* () {
      yield { kind: "thinking_delta", text: "Planning" };
      yield { kind: "text_delta", text: "I will check first." };
      yield { kind: "tool_call_start", id: "call-1", name: "Agent" };
      await more.wait;
      yield { kind: "tool_call_complete", id: "call-1", name: "Agent", input: {} };
      yield { kind: "message_stop", stop_reason: "tool_calls" };
    });
    const events = Array.fromAsync(
      streamWithRetry(requestContext(sessionId), runner, {}, { reportWaiting: true }),
    );
    await passTime(30_000);
    expect(currentWait(sessionId)).toMatchObject({
      phase: "stalled",
      received: { text: true, thinking: true, toolCall: true },
      message: expect.stringMatching(
        /^Waiting for Gemini 4 Carbon: no data for 3[01]s\. It is still writing a tool call\.$/,
      ),
    });
    more.open();
    await events;
    expect(currentWait(sessionId)).toBeUndefined();
  });

  it("refreshes a long wait at a slow fixed cadence, never every second", async () => {
    const sessionId = "wait-cadence";
    const reply = gate();
    const { waits, stop } = published(sessionId);
    const runner = scriptedRunner(async function* () {
      await reply.wait;
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    const events = Array.fromAsync(
      streamWithRetry(requestContext(sessionId), runner, {}, { reportWaiting: true }),
    );
    await passTime(3_000);
    await advance(REVIEW_MS);
    expect(waits).toHaveLength(1);
    await passTime(WAIT_REFRESH_MS);
    expect(waits).toHaveLength(2);
    reply.open();
    await events;
    stop();
    expect(waits.at(-1)).toBeUndefined();
  });

  it("shows a retry with its count against the real bound, and keeps the count on the next wait", async () => {
    const sessionId = "wait-retry";
    const reply = gate();
    const runner = scriptedRunner(async function* (attempt) {
      if (attempt === 1) throw new Error("connection reset");
      await reply.wait;
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    const { waits, stop } = published(sessionId);
    const events = Array.fromAsync(
      streamWithRetry(requestContext(sessionId), runner, {}, { reportWaiting: true }),
    );
    await settle();
    expect(waits[0]).toMatchObject({
      phase: "retry_wait",
      retry: { attempt: 1, maxAttempts: 4 },
      message: "The request to Gemini 4 Carbon failed (attempt 1 of 4). Trying again in 3 s.",
    });
    await advance(3_000);
    await passTime(10_000);
    expect(currentWait(sessionId)).toMatchObject({
      phase: "awaiting_response",
      message: expect.stringMatching(
        /^Waiting for Gemini 4 Carbon to start answering \(attempt 2 of 4\): 1[01]s\.$/,
      ),
    });
    reply.open();
    await events;
    stop();
  });

  it("keeps the wait a cancel ended so the turn can say what it waited for", async () => {
    const sessionId = "wait-cancelled";
    const controller = new AbortController();
    const runner = scriptedRunner(async function* (_attempt, ctx) {
      yield { kind: "text_delta", text: "I will launch an audit." };
      await new Promise((resolve) => ctx.abortSignal?.addEventListener("abort", resolve));
      throw new Error("aborted");
    });
    const events = Array.fromAsync(
      streamWithRetry(
        requestContext(sessionId, controller.signal),
        runner,
        {},
        {
          reportWaiting: true,
        },
      ),
    );
    await passTime(267_000);
    controller.abort();
    await events.catch(() => undefined);
    const wait = takeInterruptedWait(sessionId);
    if (wait === undefined) throw new Error("Missing the interrupted wait");
    expect(interruptedWaitText(wait, Date.now())).toMatch(
      /^Interrupted after 4m 2[78]s with no data from Gemini 4 Carbon; its reply had started\.$/,
    );
    expect(takeInterruptedWait(sessionId)).toBeUndefined();
  });

  it("publishes nothing for a request that does not report its wait", async () => {
    const sessionId = "wait-unreported";
    const reply = gate();
    const runner = scriptedRunner(async function* () {
      await reply.wait;
      yield { kind: "message_stop", stop_reason: "stop" };
    });
    const events = Array.fromAsync(streamWithRetry(requestContext(sessionId), runner, {}));
    await passTime(30_000);
    expect(currentWait(sessionId)).toBeUndefined();
    reply.open();
    await events;
  });
});
