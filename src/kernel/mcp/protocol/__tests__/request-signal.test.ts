import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { effectiveMcpTimeoutMs, REQUEST_TIMEOUT_MS } from "@/kernel/mcp/protocol/constants.ts";
import {
  announceCancelled,
  mcpRequestSignal,
  rejectPendingOnAbort,
} from "@/kernel/mcp/protocol/request-signal.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";

afterEach(() => mock.restore());

describe("effectiveMcpTimeoutMs", () => {
  test.each([
    undefined,
    -1000,
    0,
    1,
    999,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])("falls back for an absent or unsupported timeout (%s)", (timeout) =>
    expect(effectiveMcpTimeoutMs(timeout)).toBe(REQUEST_TIMEOUT_MS));
  test.each([1000, 5000, 60_000])("retains a supported timeout (%s)", (timeout) => {
    expect(effectiveMcpTimeoutMs(timeout)).toBe(timeout);
  });
});

describe("mcpRequestSignal", () => {
  test.each([
    undefined,
    999,
    1000,
    5000,
  ])("uses the effective configured deadline (%s)", (timeout) => {
    const deadline = spyOn(AbortSignal, "timeout");
    mcpRequestSignal(undefined, timeout);
    expect(deadline).toHaveBeenCalledWith(effectiveMcpTimeoutMs(timeout));
  });
  test("without a turn signal, abort is only the deadline", () => {
    const signal = mcpRequestSignal();
    expect(signal.aborted).toBe(false);
  });

  test("a pre-aborted turn signal aborts the combined signal immediately", () => {
    const turn = new AbortController();
    turn.abort();
    expect(mcpRequestSignal(turn.signal).aborted).toBe(true);
  });

  test("aborting the turn signal aborts the combined signal", () => {
    const turn = new AbortController();
    const combined = mcpRequestSignal(turn.signal);
    expect(combined.aborted).toBe(false);
    turn.abort();
    expect(combined.aborted).toBe(true);
  });
});

describe("rejectPendingOnAbort", () => {
  test("fires once when the turn aborts", async () => {
    const turn = new AbortController();
    let rejected: Error | null = null;
    const drop = rejectPendingOnAbort(turn.signal, (error) => {
      rejected = error;
    });
    turn.abort();
    await Promise.resolve();
    expect(rejected).toBeInstanceOf(AbortError);
    drop();
  });

  test("cleanup prevents a late abort from firing", async () => {
    const turn = new AbortController();
    let rejected: Error | null = null;
    const drop = rejectPendingOnAbort(turn.signal, (error) => {
      rejected = error;
    });
    drop();
    turn.abort();
    await Promise.resolve();
    expect(rejected).toBeNull();
  });
});

describe("announceCancelled", () => {
  test("names the abandoned request and why", () => {
    const announce = mock();
    announceCancelled({ announce }, { id: 7, method: "tools/call", reason: "stopped" });
    expect(announce.mock.calls).toEqual([
      ["notifications/cancelled", { requestId: 7, reason: "stopped" }],
    ]);
  });

  test("never cancels the handshake", () => {
    const announce = mock();
    announceCancelled({ announce }, { id: 0, method: "initialize", reason: "timed out" });
    expect(announce).not.toHaveBeenCalled();
  });
});
