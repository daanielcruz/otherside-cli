import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServerConfig, McpServerInspection } from "@/kernel/mcp/index.ts";
import { patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { SPINNER_CYCLE_MS, spinnerFrame } from "@/ui/chrome/progress/index.ts";
import {
  initialMenuIndex,
  type McpServerRow,
  serverMenuOptions,
  serverStatus,
} from "@/ui/panels/mcp/data.ts";
import { renderMcpServerDetail } from "@/ui/panels/mcp/server-detail.ts";

const URL = "https://mcp.example.test/mcp";
const REMOTE: McpServerConfig = { type: "http", url: URL };
const TOOL = { name: "lookup", description: "", inputSchema: {} };

let isolatedEnv: IsolatedTestEnv | undefined;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-server-detail-"));
  isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
});
afterEach(() => {
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(root);
});

function row(
  inspection: Partial<McpServerInspection>,
  config: McpServerConfig = REMOTE,
  enabled = true,
): McpServerRow {
  return {
    name: "weather",
    config,
    enabled,
    inspection: { status: "connected", statusText: "", tools: [], error: null, ...inspection },
  };
}

async function signIn(): Promise<void> {
  await patchOAuthRecord(
    "weather",
    { token: { accessToken: "fixture-access", tokenType: "Bearer", obtainedAt: 1 } },
    URL,
  );
}

function labels(server: McpServerRow): string[] {
  return serverMenuOptions(server).map((option) => option.label);
}

describe("MCP progress frames", () => {
  test("uses the shared spinner cycle", () => {
    const frames = ["◰", "◳", "◲", "◱"] as const;
    const step = SPINNER_CYCLE_MS / frames.length;
    expect(frames.map((_, index) => spinnerFrame(index * step))).toEqual([...frames]);
    expect(spinnerFrame(step - 1)).toBe(frames[0]);
    expect(spinnerFrame(SPINNER_CYCLE_MS)).toBe(frames[0]);
  });

  test("keeps the initial connection marker static while reconnects animate", () => {
    expect(serverStatus(row({ status: "pending" })).mark.glyph).toBe("…");
    const render = (nowMs: number) =>
      renderMcpServerDetail({
        server: row({}),
        width: 100,
        busy: { kind: "reconnect" },
        error: null,
        menuIndex: 0,
        nowMs,
      })
        .map(stripAnsi)
        .join("\n");
    expect(render(0)).toContain("◰  Establishing connection to MCP server");
    expect(render(SPINNER_CYCLE_MS / 4)).toContain("◳  Establishing connection to MCP server");
  });
});

describe("MCP server actions", () => {
  test("a server waiting for sign-in offers Authenticate", () => {
    expect(labels(row({ status: "needs-auth" }))).toEqual(["Authenticate", "Disable"]);
  });

  test("a signed-in server offers to sign in again or forget the sign-in", async () => {
    await signIn();
    const server = row({ tools: [TOOL] });

    expect(labels(server)).toEqual([
      "View tools",
      "Re-authenticate",
      "Clear authentication",
      "Reconnect",
      "Disable",
    ]);
    expect(initialMenuIndex(serverMenuOptions(server))).toBe(0);
  });

  test("the menu never opens focused on an action that discards credentials", async () => {
    await signIn();
    const options = serverMenuOptions(row({ status: "failed", error: "boom" }));

    expect(options.map((option) => option.label)).toEqual([
      "Re-authenticate",
      "Clear authentication",
      "Reconnect",
      "Disable",
    ]);
    expect(initialMenuIndex(options)).toBe(2);
  });

  test("a configured Authorization header replaces the sign-in actions with Reconnect", () => {
    const config: McpServerConfig = { ...REMOTE, headers: { authorization: "Bearer inline" } };
    expect(labels(row({ status: "needs-auth" }, config))).toEqual(["Reconnect", "Disable"]);
  });

  test("local and disabled servers offer no sign-in", () => {
    const local: McpServerConfig = { type: "stdio", command: "docs", args: [], env: {} };
    expect(labels(row({ tools: [TOOL] }, local))).toEqual(["View tools", "Reconnect", "Disable"]);
    expect(labels(row({ status: "disabled" }, REMOTE, false))).toEqual(["Enable"]);
  });
});

describe("MCP server detail", () => {
  function screen(
    server: McpServerRow,
    busy: Parameters<typeof renderMcpServerDetail>[0]["busy"] = null,
  ) {
    return renderMcpServerDetail({
      server,
      width: 90,
      terminalRows: 40,
      busy,
      error: null,
      menuIndex: 0,
      nowMs: 0,
    }).map((line) => stripAnsi(line).trimEnd());
  }

  test("a server waiting for sign-in shows its state without a duplicate issue row", () => {
    const rows = screen(row({ status: "needs-auth", error: "401 unauthorized" }));
    expect(rows.join("\n")).not.toContain("Issue");
    expect(rows.some((line) => /^ {2}Auth: {13}✘ not authenticated$/.test(line))).toBe(true);
  });

  test("a failed server explains why", () => {
    const rows = screen(row({ status: "failed", error: "connection refused" }));
    expect(rows.some((line) => /^ {2}Issue: {12}connection refused$/.test(line))).toBe(true);
  });

  test("a server serving tools with nobody signed in says so instead of claiming a sign-in", () => {
    const rows = screen(row({ tools: [TOOL] }));
    expect(rows).toContain("  Auth:             not signed in");
    expect(labels(row({ tools: [TOOL] }))).toEqual([
      "View tools",
      "Authenticate",
      "Reconnect",
      "Disable",
    ]);
  });

  test("a server serving tools through configured headers counts as authenticated", () => {
    const config: McpServerConfig = { ...REMOTE, headers: { "X-Api-Key": "fixture" } };
    const rows = screen(row({ tools: [TOOL] }, config));
    expect(rows).toContain("  Auth:             ✔ authenticated");
  });

  test("the facts read as a labelled table whose long values wrap under their own column", () => {
    const command = `node ${"/fixture/path".repeat(8)}/server.mjs`;
    const local: McpServerConfig = {
      type: "stdio",
      command: "node",
      args: [command.slice(5)],
      env: {},
    };
    const rows = screen(row({ tools: [TOOL] }, local));
    const start = rows.indexOf("  Weather MCP Server");

    expect(rows[start - 1]).toMatch(/^─+$/);
    expect(rows[start + 2]).toBe("  Status:           ✔ connected");
    expect(rows[start + 3]).toStartWith("  Command:          node /fixture/path");
    expect(rows[start + 4]).toMatch(/^ {20}\S/);
    expect(rows).toContain("  Capabilities: tools");
    expect(rows).toContain("  Tools: 1 tool");
    expect(rows).toContain("  ❯ 1. View tools");
    expect(rows).toContain("    2. Reconnect");
    expect(rows).toContain("  ↑/↓ to navigate · Enter to select · Esc to back");
  });

  test("a command's local paths read as written, its configured secrets and keyed values hidden", () => {
    const local: McpServerConfig = {
      type: "stdio",
      command: "/opt/fixture/3f2a9c4e-7b1d-4e8a-9c3f-2d6b8e1a4f70/bin/server",
      args: ["--api-key", "fixture-key-value", "/srv/fixture-secret-value/data"],
      env: { FIXTURE_TOKEN: "fixture-secret-value" },
    };
    const rows = screen(row({ tools: [TOOL] }, local)).join("\n");

    expect(rows).toContain("/opt/fixture/3f2a9c4e-7b1d-4e8a-9c3f-2d6b8e1a4f70/bin/server");
    expect(rows).toContain("--api-key [REDACTED] /srv/[REDACTED]/data");
    expect(rows).not.toContain("fixture-key-value");
  });

  test("a failed action reads as an error above the actions", () => {
    const rows = renderMcpServerDetail({
      server: row({ status: "needs-auth" }),
      width: 90,
      busy: null,
      error: "browser sign-in refused",
      menuIndex: 0,
    }).map((line) => stripAnsi(line).trimEnd());
    expect(rows).toContain("  Error: browser sign-in refused");
  });

  test("reconnecting a remote server has its own screen naming the server as configured", () => {
    const rows = screen(row({ status: "needs-auth" }), { kind: "reconnect" });
    const body = rows.join("\n");

    expect(rows).toContain("  Connecting to weather…");
    expect(body).toMatch(/^ {2}\S {2}Establishing connection to MCP server$/m);
    expect(rows).toContain("  This may take a few moments.");
    expect(rows.slice(0, 2)).toEqual(["❯ /mcp", ""]);
    expect(rows[2]).toMatch(/^─+$/);
    expect(body).not.toContain("MCP Server\n");
    expect(body).not.toContain("navigate");
  });

  test("reconnecting a local server restarts its process under the server title", () => {
    const local: McpServerConfig = { type: "stdio", command: "docs", args: [], env: {} };
    const rows = screen(row({}, local), { kind: "reconnect" });

    expect(rows).toContain("  Weather MCP Server");
    expect(rows).toContain("  Reconnecting to weather");
    expect(rows.join("\n")).toMatch(/ {2}\S {2}Restarting MCP server process/);
  });
});
