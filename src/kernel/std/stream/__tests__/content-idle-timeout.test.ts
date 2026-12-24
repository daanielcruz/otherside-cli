import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import {
  getContentIdleTimeoutMs,
  isContentProgressEvent,
  PARSED_FRAME,
  type TranslatedEvent,
  wrapProviderEventsWithContentIdleTimeout,
} from "../content-idle-timeout.ts";
import { firstResponseWindowMs, StreamSilenceError } from "../idle-timeout.ts";

const ENV_KEY = "OTHERSIDE_CONTENT_IDLE_TIMEOUT_MS";

describe("getContentIdleTimeoutMs", () => {
  afterEach(() => {
    delete process.env[ENV_KEY];
  });

  test("defaults to 180s", () => {
    delete process.env[ENV_KEY];
    expect(getContentIdleTimeoutMs()).toBe(180_000);
  });

  test("env override wins", () => {
    process.env[ENV_KEY] = "45000";
    expect(getContentIdleTimeoutMs()).toBe(45_000);
  });

  test("invalid or non-positive env falls back to the default", () => {
    process.env[ENV_KEY] = "not-a-number";
    expect(getContentIdleTimeoutMs()).toBe(180_000);
    process.env[ENV_KEY] = "0";
    expect(getContentIdleTimeoutMs()).toBe(180_000);
  });

  test("no env, no provider default -> 180s", () => {
    delete process.env[ENV_KEY];
    expect(getContentIdleTimeoutMs()).toBe(180_000);
  });

  test("no env, providerDefaultMs 600s -> 600s", () => {
    delete process.env[ENV_KEY];
    expect(getContentIdleTimeoutMs(600_000)).toBe(600_000);
  });

  test("env set wins over providerDefaultMs", () => {
    const previous = process.env[ENV_KEY];
    try {
      process.env[ENV_KEY] = "45000";
      expect(getContentIdleTimeoutMs(600_000)).toBe(45_000);
    } finally {
      if (previous === undefined) delete process.env[ENV_KEY];
      else process.env[ENV_KEY] = previous;
    }
  });

  test("non-positive or NaN providerDefaultMs falls back to the default", () => {
    delete process.env[ENV_KEY];
    expect(getContentIdleTimeoutMs(0)).toBe(180_000);
    expect(getContentIdleTimeoutMs(-1)).toBe(180_000);
    expect(getContentIdleTimeoutMs(Number.NaN)).toBe(180_000);
  });
});

describe("isContentProgressEvent", () => {
  test("counts text/thinking/tool/message/usage events as progress", () => {
    const progressEvents: ProviderEvent[] = [
      { kind: "message_start" },
      { kind: "usage" },
      {
        kind: "usage_limits",
        provider: "codex",
        usage: {},
        account: { provider: "codex", id: "fixture", identity: "" },
      },
      { kind: "text_delta", text: "hi" },
      { kind: "thinking_delta", text: "hmm" },
      { kind: "thinking_signature", signature: "sig" },
      { kind: "tool_call_start", id: "1", name: "read" },
      { kind: "tool_call_input_delta", id: "1", partial: "{}" },
      { kind: "tool_call_complete", id: "1", name: "read", input: {} },
      { kind: "message_stop", stop_reason: "end_turn" },
    ];
    for (const ev of progressEvents) expect(isContentProgressEvent(ev)).toBe(true);
  });

  test("does not count retry/error control events as progress", () => {
    const controlEvents: ProviderEvent[] = [
      {
        kind: "retry_status",
        attempt: 1,
        maxAttempts: 10,
        delayMs: 0,
        reason: "x",
      },
      { kind: "stream_reset", reason: "x", attempt: 1 },
      { kind: "error", error: "boom" },
      {
        kind: "quota_exhausted",
        provider: "p",
        model: "m",
        resetEpochMs: null,
        message: "x",
      },
    ];
    for (const ev of controlEvents) expect(isContentProgressEvent(ev)).toBe(false);
  });
});

async function* delayedEvents(
  items: { ev: ProviderEvent; delayMs: number }[],
): AsyncIterable<ProviderEvent> {
  for (const item of items) {
    await new Promise((resolve) => setTimeout(resolve, item.delayMs));
    yield item.ev;
  }
}

async function collectUntilError(
  it: AsyncIterable<ProviderEvent>,
): Promise<{ events: ProviderEvent[]; error: unknown }> {
  const events: ProviderEvent[] = [];
  try {
    for await (const ev of it) events.push(ev);
    return { events, error: null };
  } catch (error) {
    return { events, error };
  }
}

describe("wrapProviderEventsWithContentIdleTimeout", () => {
  // The wrapper now samples a lastProgressAt timestamp on a coarse periodic
  // tick instead of re-arming a timer per event; these tests pass a fast tick
  // (well below timeoutMs) so expiry is still detected quickly in a test.
  const FAST_TICK_MS = 10;

  test("throws StreamSilenceError when the parsed stream stops yielding content", async () => {
    // The upstream iterable never resolves again after the first event — this
    // is the ping-hole scenario: bytes could keep flowing, but no more
    // ProviderEvents ever surface, so only the content deadline can catch it.
    async function* stalledAfterFirst(): AsyncIterable<ProviderEvent> {
      yield { kind: "text_delta", text: "hello" };
      await new Promise(() => {}); // never resolves
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(stalledAfterFirst(), {
      timeoutMs: 30,
      checkIntervalMs: FAST_TICK_MS,
    });
    const { events, error } = await collectUntilError(wrapped);
    expect(events).toEqual([{ kind: "text_delta", text: "hello" }]);
    expect(error).toBeInstanceOf(StreamSilenceError);
    // silenceMs reports the configured timeout, not the tick-lagged wall time it
    // actually took to notice — detection can lag by up to one tick.
    expect((error as StreamSilenceError).silenceMs).toBe(30);
    expect((error as StreamSilenceError).scope).toBe("content");
    expect((error as StreamSilenceError).keepaliveProven).toBe(false);
  });

  test("says on the error whether the request's transport proves the connection alive", async () => {
    async function* stalled(): AsyncIterable<ProviderEvent> {
      await new Promise(() => {});
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(stalled(), {
      timeoutMs: 30,
      checkIntervalMs: FAST_TICK_MS,
      keepaliveProven: true,
    });
    const { error } = await collectUntilError(wrapped);
    expect((error as StreamSilenceError).keepaliveProven).toBe(true);
  });

  test("content events re-arm the deadline — steady content never throws", async () => {
    const items = [
      { ev: { kind: "text_delta" as const, text: "a" }, delayMs: 5 },
      { ev: { kind: "text_delta" as const, text: "b" }, delayMs: 20 },
      { ev: { kind: "text_delta" as const, text: "c" }, delayMs: 20 },
      {
        ev: { kind: "message_stop" as const, stop_reason: "end_turn" },
        delayMs: 20,
      },
    ];
    const wrapped = wrapProviderEventsWithContentIdleTimeout(delayedEvents(items), {
      timeoutMs: 30,
      checkIntervalMs: FAST_TICK_MS,
    });
    const { events, error } = await collectUntilError(wrapped);
    expect(error).toBeNull();
    expect(events.map((e) => e.kind)).toEqual([
      "text_delta",
      "text_delta",
      "text_delta",
      "message_stop",
    ]);
  });

  test("parsed frames re-arm the deadline and are never forwarded", async () => {
    async function* framesWithoutEvents(): AsyncIterable<TranslatedEvent> {
      yield { kind: "text_delta", text: "a" };
      for (let frame = 0; frame < 6; frame += 1) {
        await new Promise((resolve) => setTimeout(resolve, 15));
        yield PARSED_FRAME;
      }
      yield { kind: "message_stop", stop_reason: "end_turn" };
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(framesWithoutEvents(), {
      timeoutMs: 40,
      checkIntervalMs: 5,
    });
    const { events, error } = await collectUntilError(wrapped);
    expect(error).toBeNull();
    expect(events.map((e) => e.kind)).toEqual(["text_delta", "message_stop"]);
  });

  test("throws before any event when the stream never produces a first event", async () => {
    // Retry classification of the thrown error is covered at the transport
    // layer (classify/__tests__/retry.test.ts) — kernel tests stay engine-free.
    async function* stalled(): AsyncIterable<ProviderEvent> {
      await new Promise(() => {});
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(stalled(), {
      timeoutMs: 20,
      checkIntervalMs: FAST_TICK_MS,
    });
    const { events, error } = await collectUntilError(wrapped);
    expect(events).toEqual([]);
    expect(error).toBeInstanceOf(StreamSilenceError);
    expect((error as StreamSilenceError).scope).toBe("content");
  });

  test("continuously producing upstream with downstream sleep longer than timeout after each yielded progress event does not timeout", async () => {
    async function* slowUpstream(): AsyncIterable<ProviderEvent> {
      yield { kind: "text_delta", text: "a" };
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield { kind: "text_delta", text: "b" };
      await new Promise((resolve) => setTimeout(resolve, 5));
      yield { kind: "text_delta", text: "c" };
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(slowUpstream(), {
      timeoutMs: 20,
      checkIntervalMs: 5,
    });
    const events: ProviderEvent[] = [];
    let error: unknown = null;
    try {
      for await (const ev of wrapped) {
        events.push(ev);
        await new Promise((resolve) => setTimeout(resolve, 45));
      }
    } catch (err) {
      error = err;
    }
    expect(error).toBeNull();
    expect(events.map((e) => e.kind)).toEqual(["text_delta", "text_delta", "text_delta"]);
  });

  test("genuinely outstanding next with no progress times out", async () => {
    async function* slowUpstream(): AsyncIterable<ProviderEvent> {
      yield { kind: "text_delta", text: "a" };
      await new Promise((resolve) => setTimeout(resolve, 100));
      yield { kind: "text_delta", text: "b" };
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(slowUpstream(), {
      timeoutMs: 20,
      checkIntervalMs: 5,
    });
    const { events, error } = await collectUntilError(wrapped);
    expect(events).toEqual([{ kind: "text_delta", text: "a" }]);
    expect(error).toBeInstanceOf(StreamSilenceError);
    expect((error as StreamSilenceError).scope).toBe("content");
  });

  test("repeated non-progress events accumulate upstream wait and eventually timeout rather than rearm", async () => {
    async function* nonProgressUpstream(): AsyncIterable<ProviderEvent> {
      yield { kind: "text_delta", text: "a" };
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield {
        kind: "retry_status",
        attempt: 1,
        maxAttempts: 5,
        delayMs: 0,
        reason: "",
      };
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield {
        kind: "retry_status",
        attempt: 2,
        maxAttempts: 5,
        delayMs: 0,
        reason: "",
      };
      await new Promise((resolve) => setTimeout(resolve, 15));
      yield {
        kind: "retry_status",
        attempt: 3,
        maxAttempts: 5,
        delayMs: 0,
        reason: "",
      };
    }
    const wrapped = wrapProviderEventsWithContentIdleTimeout(nonProgressUpstream(), {
      timeoutMs: 40,
      checkIntervalMs: 5,
    });
    const { events, error } = await collectUntilError(wrapped);
    // Timer scheduling granularity determines which retry races with the deadline.
    // The contract is that control events do not prevent expiry, not an exact event count.
    expect(events[0]).toEqual({ kind: "text_delta", text: "a" });
    expect(events.slice(1).every((event) => event.kind === "retry_status")).toBe(true);
    expect(error).toBeInstanceOf(StreamSilenceError);
    expect((error as StreamSilenceError).scope).toBe("content");
  });
});

describe("wrapProviderEventsWithContentIdleTimeout upload window", () => {
  const DEADLINE_MS = 300_000;
  const ONE_SECOND_TICK_MS = 1_000;
  // A request carrying ~90 MB of audio: about 400 s to send at 300 KB/s.
  const AUDIO_REQUEST_BYTES = 119_600_000;
  const AUDIO_WINDOW_MS = firstResponseWindowMs(DEADLINE_MS, AUDIO_REQUEST_BYTES);

  interface HeldUpstream {
    events: AsyncIterable<TranslatedEvent>;
    release: () => void;
  }

  // Yields `first` once released, then never produces anything again.
  function heldUpstream(first: TranslatedEvent[]): HeldUpstream {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    async function* events(): AsyncIterable<TranslatedEvent> {
      await gate;
      yield* first;
      await new Promise(() => {});
    }
    return { events: events(), release: () => open() };
  }

  interface PendingPull {
    settled: boolean;
    value?: ProviderEvent;
    error?: unknown;
  }

  function pull(iterator: AsyncIterator<ProviderEvent>): PendingPull {
    const outcome: PendingPull = { settled: false };
    iterator.next().then(
      (result) => {
        outcome.settled = true;
        outcome.value = result.value;
      },
      (error: unknown) => {
        outcome.settled = true;
        outcome.error = error;
      },
    );
    return outcome;
  }

  async function settle(): Promise<void> {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  }

  async function advanceTo(startMs: number, targetMs: number): Promise<void> {
    jest.advanceTimersByTime(targetMs - (Date.now() - startMs));
    await settle();
  }

  function wrapHeld(upstream: HeldUpstream, uploadBytes: number): AsyncIterator<ProviderEvent> {
    return wrapProviderEventsWithContentIdleTimeout(upstream.events, {
      timeoutMs: DEADLINE_MS,
      uploadBytes,
      checkIntervalMs: ONE_SECOND_TICK_MS,
    })[Symbol.asyncIterator]();
  }

  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test("a large body's first frame may arrive after the deadline while still inside its upload window", async () => {
    const startMs = Date.now();
    const upstream = heldUpstream([PARSED_FRAME, { kind: "message_start" }]);
    const first = pull(wrapHeld(upstream, AUDIO_REQUEST_BYTES));

    await advanceTo(startMs, 400_000);
    expect(first.settled).toBe(false);

    upstream.release();
    await settle();
    expect(first.error).toBeUndefined();
    expect(first.value).toEqual({ kind: "message_start" });
  });

  test("a large body still expires once its upload window passes without a first frame", async () => {
    const startMs = Date.now();
    const first = pull(wrapHeld(heldUpstream([]), AUDIO_REQUEST_BYTES));

    await advanceTo(startMs, AUDIO_WINDOW_MS - ONE_SECOND_TICK_MS);
    expect(first.settled).toBe(false);

    await advanceTo(startMs, AUDIO_WINDOW_MS);
    expect(first.error).toBeInstanceOf(StreamSilenceError);
    expect((first.error as StreamSilenceError).silenceMs).toBe(AUDIO_WINDOW_MS);
  });

  test("a request without upload allowance keeps the plain deadline before the first frame", async () => {
    const startMs = Date.now();
    const first = pull(wrapHeld(heldUpstream([]), 0));

    await advanceTo(startMs, DEADLINE_MS - ONE_SECOND_TICK_MS);
    expect(first.settled).toBe(false);

    await advanceTo(startMs, DEADLINE_MS);
    expect(first.error).toBeInstanceOf(StreamSilenceError);
    expect((first.error as StreamSilenceError).silenceMs).toBe(DEADLINE_MS);
  });

  test("a small body widens the first window by exactly the byte watchdog's upload seconds", async () => {
    const smallBodyBytes = 64 * 1024;
    const smallWindowMs = DEADLINE_MS + 2_000;
    const startMs = Date.now();
    const first = pull(wrapHeld(heldUpstream([]), smallBodyBytes));

    await advanceTo(startMs, smallWindowMs - ONE_SECOND_TICK_MS);
    expect(first.settled).toBe(false);

    await advanceTo(startMs, smallWindowMs);
    expect(first.error).toBeInstanceOf(StreamSilenceError);
    expect((first.error as StreamSilenceError).silenceMs).toBe(smallWindowMs);
  });

  test("silence after the first frame expires at the plain deadline, not the upload window", async () => {
    const startMs = Date.now();
    const upstream = heldUpstream([PARSED_FRAME, { kind: "message_start" }]);
    const iterator = wrapHeld(upstream, AUDIO_REQUEST_BYTES);
    const first = pull(iterator);
    await advanceTo(startMs, 400_000);
    upstream.release();
    await settle();
    expect(first.value).toEqual({ kind: "message_start" });

    const second = pull(iterator);
    await advanceTo(startMs, 400_000 + DEADLINE_MS - ONE_SECOND_TICK_MS);
    expect(second.settled).toBe(false);

    await advanceTo(startMs, 400_000 + DEADLINE_MS);
    expect(second.error).toBeInstanceOf(StreamSilenceError);
    expect((second.error as StreamSilenceError).silenceMs).toBe(DEADLINE_MS);
    expect((second.error as StreamSilenceError).scope).toBe("content");
  });
});
