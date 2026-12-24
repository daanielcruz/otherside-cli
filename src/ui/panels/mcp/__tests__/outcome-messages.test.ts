import { describe, expect, test } from "bun:test";
import type { McpServerConfig, McpServerInspection } from "@/kernel/mcp/index.ts";
import {
  authenticatedMessage,
  changeFailedMessage,
  reconnectErrorMessage,
  reconnectedMessage,
} from "@/ui/panels/mcp/outcome-messages.ts";

const CONFIG: McpServerConfig = { type: "http", url: "https://example.test/mcp" };

function inspection(status: McpServerInspection["status"], error: string | null = null) {
  return { status, statusText: status, tools: [], error } satisfies McpServerInspection;
}

describe("sign-in outcome", () => {
  test.each([
    [false, "Authentication successful. Connected to weather."],
    [true, "Authentication successful. Reconnected to weather."],
  ])("a server that connects reports success (was authenticated: %p)", (wasAuthenticated, text) => {
    expect(
      authenticatedMessage({
        serverName: "weather",
        config: CONFIG,
        inspection: inspection("connected"),
        wasAuthenticated,
      }),
    ).toEqual({ text, isError: false });
  });

  test("a server that still wants authentication rejected the new credentials", () => {
    expect(
      authenticatedMessage({
        serverName: "weather",
        config: CONFIG,
        inspection: inspection("needs-auth"),
        wasAuthenticated: false,
      }),
    ).toEqual({
      text: "Got new credentials, but weather rejected them on reconnect. Try re-authenticating, or restart otherside if it persists.",
      isError: true,
    });
  });

  test("a server that fails to connect reports why, or how to retry", () => {
    const failed = (error: string | null) =>
      authenticatedMessage({
        serverName: "weather",
        config: CONFIG,
        inspection: inspection("failed", error),
        wasAuthenticated: false,
      }).text;

    expect(failed("connection refused")).toBe(
      "Got new credentials, but reconnecting to weather failed: connection refused",
    );
    expect(failed(null)).toBe(
      "Got new credentials, but reconnecting to weather failed. Restart otherside to retry.",
    );
  });
});

describe("reconnect outcome", () => {
  const reconnect = (state: McpServerInspection) =>
    reconnectedMessage({ serverName: "weather", config: CONFIG, inspection: state });

  test("each connection state reports in one line", () => {
    expect(reconnect(inspection("connected"))).toEqual({
      text: "Reconnected to weather.",
      isError: false,
    });
    expect(
      reconnect({ ...inspection("connected", "tools/list timed out"), toolsError: true }).text,
    ).toBe("Reconnected to weather, but fetching tools failed: tools/list timed out");
    expect(reconnect(inspection("needs-auth")).text).toBe(
      "weather requires authentication. Use the 'Authenticate' option.",
    );
    expect(reconnect(inspection("failed", "connection refused")).text).toBe(
      "Failed to reconnect to weather: connection refused",
    );
    expect(reconnect(inspection("failed")).text).toBe("Failed to reconnect to weather.");
  });

  test("a reconnect that threw before settling says so", () => {
    expect(reconnectErrorMessage("fixture-notes", "socket closed")).toEqual({
      text: "Error reconnecting to fixture-notes: socket closed",
      isError: true,
    });
  });
});

describe("server change outcome", () => {
  test.each([
    "enable",
    "disable",
    "approve",
    "reject",
  ] as const)("a %s that could not be saved names the change and why", (change) => {
    expect(changeFailedMessage(change, "fixture-notes", "settings file is read-only")).toEqual({
      text: `Failed to ${change} MCP server "fixture-notes": settings file is read-only`,
      isError: true,
    });
  });
});
