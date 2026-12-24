import { describe, expect, it } from "bun:test";
import { McpHttpError, McpTimeoutError, UnauthorizedError } from "@/kernel/mcp/protocol/types.ts";
import {
  FIRST_DIAL_RETRY_DELAYS_MS,
  RECONNECT_DELAYS_MS,
  reconnectDelayMs,
  reconnectsAfterDrop,
  retriesFirstDial,
} from "@/kernel/mcp/runtime/reconnect.ts";
import {
  isTransientFailure,
  TransientFailureStreak,
} from "@/kernel/mcp/transport/transient-failure.ts";

function withCode(code: string): Error {
  return Object.assign(new Error("the fictional socket went away"), { code });
}

describe("how long a connection waits between attempts", () => {
  it("starts at one second, doubles, and stops at thirty", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(reconnectDelayMs)).toEqual([
      1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000,
    ]);
  });

  it("dials a dropped connection at once, then four more times", () => {
    expect(RECONNECT_DELAYS_MS).toEqual([0, 1_000, 2_000, 4_000, 8_000]);
  });

  it("retries a failed first connection three times", () => {
    expect(FIRST_DIAL_RETRY_DELAYS_MS).toEqual([1_000, 2_000, 4_000]);
  });
});

describe("which connections are dialed again", () => {
  it("a dropped network connection is; a local process is not", () => {
    expect(reconnectsAfterDrop({ type: "http", url: "https://harbor.example/mcp" })).toBe(true);
    expect(reconnectsAfterDrop({ type: "sse", url: "https://harbor.example/sse" })).toBe(true);
    expect(reconnectsAfterDrop({ type: "ws", url: "wss://harbor.example/mcp" })).toBe(true);
    expect(reconnectsAfterDrop({ type: "stdio", command: "harbor", args: [] })).toBe(false);
  });

  it("a failed first connection is retried only over http and sse", () => {
    expect(retriesFirstDial({ type: "http", url: "https://harbor.example/mcp" })).toBe(true);
    expect(retriesFirstDial({ type: "sse", url: "https://harbor.example/sse" })).toBe(true);
    expect(retriesFirstDial({ type: "ws", url: "wss://harbor.example/mcp" })).toBe(false);
    expect(retriesFirstDial({ type: "stdio", command: "harbor", args: [] })).toBe(false);
  });
});

describe("a failure in passing", () => {
  it.each([
    ["a refused socket, as the runtime names it", withCode("ConnectionRefused")],
    ["a refused socket, as the system names it", withCode("ECONNREFUSED")],
    ["a reset socket", withCode("ECONNRESET")],
    ["a server out of service", new McpHttpError("HTTP 503", 503)],
    ["a gateway failure", new McpHttpError("HTTP 502", 502)],
    ["a deadline", new McpTimeoutError("no answer in time")],
  ])("includes %s", (_label, error) => {
    expect(isTransientFailure(error)).toBe(true);
  });

  it.each([
    ["a missing endpoint", new McpHttpError("HTTP 404", 404)],
    [
      "a sign-in refusal",
      new UnauthorizedError({
        message: "HTTP 401",
        challenge: { resourceMetadataUrl: null, scope: null },
      }),
    ],
    ["a protocol error", new Error("MCP `initialize` error: bad request")],
    ["a value that is not an error", "unreachable"],
  ])("leaves out %s", (_label, error) => {
    expect(isTransientFailure(error)).toBe(false);
  });

  it("three in a row lose the connection", () => {
    const streak = new TransientFailureStreak();
    expect(streak.failed(withCode("ECONNRESET"))).toBe(false);
    expect(streak.failed(withCode("ECONNRESET"))).toBe(false);
    expect(streak.failed(withCode("ECONNRESET"))).toBe(true);
  });

  it("a success or a lasting failure starts the count over", () => {
    const streak = new TransientFailureStreak();
    streak.failed(withCode("ECONNRESET"));
    streak.failed(withCode("ECONNRESET"));
    streak.succeeded();
    streak.failed(withCode("ECONNRESET"));
    streak.failed(new McpHttpError("HTTP 404", 404));
    streak.failed(withCode("ECONNRESET"));
    expect(streak.failed(withCode("ECONNRESET"))).toBe(false);
  });
});
