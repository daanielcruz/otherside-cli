import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchTurnToolCalls } from "@/engine/queue/runtime/turn/tool-dispatch.ts";
import { dispatch } from "@/engine/tools/pipeline.ts";
import * as registry from "@/engine/tools/registry.ts";
import {
  clientFor,
  closeAllClients,
  dropClient,
  setMcpClientSpawnerForTests,
} from "@/kernel/mcp/client/registry.ts";
import { setMcpOAuthFlowStarterForTests } from "@/kernel/mcp/oauth/flow.ts";
import { type McpClient, UnauthorizedError } from "@/kernel/mcp/protocol/types.ts";
import { refreshMcpTools, setMcpToolRegistry } from "@/kernel/mcp/runtime/manager.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { turnHost } from "./turn-fixture.ts";

describe("MCP calls across catalog changes", () => {
  const serverConfig = { type: "http" as const, url: "https://atlas.example/mcp" };
  let root: string;
  let previousConfigDir: string | undefined;
  let authorized: boolean;
  let oauthStarts: number;
  let toolRuns: number;

  function writeServers(enabled: boolean): void {
    writeFileSync(
      join(root, "config", "mcp.json"),
      JSON.stringify({ mcpServers: enabled ? { atlas: serverConfig } : {} }),
    );
  }

  function context(): RequestContext {
    return {
      provider: "anthropic",
      model: "test-model",
      effort: null,
      permissionMode: "default",
      sessionId: "catalog-race-session",
      cwd: root,
    };
  }

  async function reconnect(): Promise<void> {
    authorized = true;
    await refreshMcpTools(root);
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "mcp-catalog-race-"));
    mkdirSync(join(root, "config"));
    previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    authorized = false;
    oauthStarts = 0;
    toolRuns = 0;
    writeServers(true);
    setMcpToolRegistry(registry);
    setMcpOAuthFlowStarterForTests(async () => {
      oauthStarts += 1;
      throw new Error("A completed sign-in must not start again");
    });
    setMcpClientSpawnerForTests(async () => {
      if (!authorized) {
        throw new UnauthorizedError({
          message: "Sign-in required",
          challenge: { resourceMetadataUrl: null, scope: null },
        });
      }
      let closed = false;
      const client: McpClient = {
        listTools: async () => [
          { name: "search", description: "Search fictional records", inputSchema: {} },
        ],
        callTool: async () => {
          toolRuns += 1;
          return { content: [{ type: "text", text: "Found a fictional record" }] };
        },
        listResources: async () => [],
        readResource: async () => null,
        listDirectory: async () => ({ resources: [] }),
        serverCapabilities: () => null,
        serverInstructions: () => null,
        listPrompts: async () => [],
        getPrompt: async () => ({ messages: [] }),
        announce: () => {},
        isClosed: () => closed,
        close: () => {
          closed = true;
        },
      };
      return client;
    });
    await refreshMcpTools(root);
  });

  afterEach(async () => {
    await closeAllClients();
    writeServers(false);
    await refreshMcpTools(root);
    setMcpClientSpawnerForTests(null);
    setMcpOAuthFlowStarterForTests(null);
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(root);
  });

  for (const tool of ["authenticate", "complete_authentication"]) {
    test.each([
      "before dispatch",
      "during permission",
    ])(`answers stale ${tool} after reconnecting %s`, async (phase) => {
      const call = { id: "stale-auth", name: `mcp__atlas__${tool}`, input: {} };
      const roster = new Set(registry.list().map((handler) => handler.schema.name));
      expect(roster.has(call.name)).toBe(true);
      if (phase === "before dispatch") await reconnect();
      let permissionCalls = 0;
      const result = await dispatch(
        call,
        { ...context(), declaredToolNames: roster },
        {
          permission: async () => {
            permissionCalls += 1;
            await reconnect();
            return "allow";
          },
          hooks: [],
        },
      );
      expect(registry.get(call.name)).toBeUndefined();
      expect(result.tool_use_id).toBe(call.id);
      expect(result.is_error).toBeUndefined();
      expect(result.stopsTurn).toBeUndefined();
      expect(String(result.content)).toContain("already authenticated");
      expect(String(result.content)).toContain("mcp__atlas__search");
      expect(permissionCalls).toBe(phase === "before dispatch" ? 0 : 1);
      expect(oauthStarts).toBe(0);
      expect(toolRuns).toBe(0);
    });
  }

  test("a retained auth handler notices the connection before catalog publication", async () => {
    const handler = registry.get("mcp__atlas__authenticate");
    expect(handler).toBeDefined();
    authorized = true;
    await clientFor("atlas", serverConfig);
    const result = await handler!.run(
      { id: "retained-auth", name: "mcp__atlas__authenticate", input: {} },
      context(),
    );
    expect(result.is_error).toBeUndefined();
    expect(String(result.content)).toContain("already authenticated");
    expect(String(result.content)).toContain("mcp__atlas__search");
    expect(oauthStarts).toBe(0);
  });

  test("a vanished server tool returns a normal error without asking permission", async () => {
    await reconnect();
    const call = { id: "vanished-search", name: "mcp__atlas__search", input: {} };
    const roster = new Set(registry.list().map((handler) => handler.schema.name));
    expect(roster.has(call.name)).toBe(true);
    writeServers(false);
    await refreshMcpTools(root);
    let permissionCalls = 0;
    const result = await dispatch(
      call,
      { ...context(), declaredToolNames: roster },
      {
        permission: async () => {
          permissionCalls += 1;
          return { kind: "deny", message: "Must not prompt", stopsTurn: true };
        },
        hooks: [],
      },
    );
    expect(result).toEqual({
      tool_use_id: call.id,
      content: `unknown tool: ${call.name}`,
      is_error: true,
    });
    expect(permissionCalls).toBe(0);
    expect(toolRuns).toBe(0);
  });

  test.each([
    "allow",
    "deny",
  ] as const)("a server tool removed during a permission %s returns an ordinary error", async (decision) => {
    await reconnect();
    const call = { id: "removed-during-prompt", name: "mcp__atlas__search", input: {} };
    const result = await dispatch(call, context(), {
      permission: async () => {
        writeServers(false);
        await refreshMcpTools(root);
        return decision === "allow"
          ? "allow"
          : { kind: "deny", message: "Declined", stopsTurn: true };
      },
      hooks: [],
    });
    expect(result).toEqual({
      tool_use_id: call.id,
      content: `unknown tool: ${call.name}`,
      is_error: true,
    });
    expect(toolRuns).toBe(0);
  });

  test("catalog replacement does not hide actual cancellation during approval", async () => {
    const controller = new AbortController();
    const result = await dispatch(
      { id: "cancelled-auth", name: "mcp__atlas__authenticate", input: {} },
      { ...context(), abortSignal: controller.signal },
      {
        permission: async () => {
          await reconnect();
          controller.abort();
          return "allow";
        },
        hooks: [],
      },
    );
    expect(result).toEqual({
      tool_use_id: "cancelled-auth",
      content: "Interrupted by user",
      is_error: true,
    });
    expect(oauthStarts).toBe(0);
  });

  test("a disconnected server is not reported as authenticated from its old offer", async () => {
    await reconnect();
    await dropClient("atlas", serverConfig);
    const result = await dispatch(
      { id: "disconnected-auth", name: "mcp__atlas__authenticate", input: {} },
      context(),
      { permission: async () => "allow", hooks: [] },
    );
    expect(result.is_error).toBe(true);
    expect(result.stopsTurn).toBeUndefined();
    expect(String(result.content)).not.toContain("already authenticated");
    expect(oauthStarts).toBe(0);
  });

  test("stale auth and vanished calls each settle their own row and continue the turn", async () => {
    const roster = new Set(registry.list().map((handler) => handler.schema.name));
    await reconnect();
    const calls: ToolCall[] = [
      { id: "row-auth", name: "mcp__atlas__authenticate", input: {} },
      { id: "row-vanished", name: "mcp__atlas__removed_tool", input: {} },
    ];
    const host = turnHost("catalog-race-session", { cwd: root });
    const events: AgentEvent[] = [];
    const dispatches = dispatchTurnToolCalls({
      host,
      controller: new AbortController(),
      toolCalls: calls,
      ctx: { ...context(), declaredToolNames: roster },
      cancelled: () => host.cancelled,
    });
    let step = await dispatches.next();
    while (!step.done) {
      events.push(step.value);
      step = await dispatches.next();
    }
    expect(step.value).toBe("continue");
    expect(host.cancelled).toBe(false);
    expect(
      events.filter((event) => event.kind === "tool_dispatch_start").map((event) => event.id),
    ).toEqual(calls.map((call) => call.id));
    const completed = events.filter((event) => event.kind === "tool_dispatch_complete");
    expect(completed.map((event) => [event.id, event.isError])).toEqual([
      ["row-auth", false],
      ["row-vanished", true],
    ]);
    expect(host.deps.session.messages.at(-1)?.content).toHaveLength(2);
    expect(oauthStarts).toBe(0);
    expect(toolRuns).toBe(0);
  });
});
