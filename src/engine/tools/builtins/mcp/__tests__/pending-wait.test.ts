import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { ToolSearch } from "@/engine/tools/builtins/mcp/toolsearch.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";
import {
  closeAllClients,
  hasPendingMcpServers,
  setMcpClientSpawnerForTests,
} from "@/kernel/mcp/client/registry.ts";
import type { McpClient } from "@/kernel/mcp/protocol/types.ts";
import { refreshMcpTools, setMcpToolRegistry } from "@/kernel/mcp/runtime/manager.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

/** Longer than any wait a search may make, so a search that outlasts the cap shows it. */
const SLOW_CONNECT_MS = 8_000;
const CAP_MS = 5_000;
const SLACK_MS = 600;

let root = "";
let previousConfigDir: string | undefined;
let releaseConnect: (() => void) | undefined;

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
  setMcpToolRegistry(tools);
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "toolsearch-pending-wait-"));
  mkdirSync(join(root, "user"), { recursive: true });
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "user");
  writeFileSync(
    join(root, "user", "mcp.json"),
    JSON.stringify({
      mcpServers: { quarry: { type: "stdio", command: "quarry-server", args: [] } },
    }),
  );
  // The server's first connection hangs until the test lets it fail, the way a
  // server slow to start holds the startup connect.
  setMcpClientSpawnerForTests(
    () =>
      new Promise<McpClient>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("quarry never started")), SLOW_CONNECT_MS);
        releaseConnect = () => {
          clearTimeout(timer);
          reject(new Error("quarry never started"));
        };
      }),
  );
});

afterEach(async () => {
  releaseConnect?.();
  setMcpClientSpawnerForTests(null);
  await closeAllClients();
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  removeScratch(root);
});

function searchCtx(abortSignal?: AbortSignal): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "toolsearch-pending-wait",
    cwd: root,
    ...(abortSignal !== undefined ? { abortSignal } : {}),
  };
}

async function searchNothing(abortSignal?: AbortSignal): Promise<{ ms: number; text: string }> {
  const start = Date.now();
  const result = await ToolSearch.run(
    { id: "search", name: "ToolSearch", input: { query: "zzz-nothing-matches" } },
    searchCtx(abortSignal),
  );
  return { ms: Date.now() - start, text: String(result.content) };
}

/** Starts the startup connect and waits until the server reads as connecting. */
async function startupConnecting(): Promise<{ startup: Promise<void> }> {
  const startup = refreshMcpTools(root).catch(() => {});
  while (!hasPendingMcpServers()) await Bun.sleep(5);
  return { startup };
}

describe("a search that waits for connecting servers while the startup connect runs", () => {
  test(
    "returns within the wait limit and names the server still connecting",
    async () => {
      const { startup } = await startupConnecting();
      const { ms, text } = await searchNothing();
      expect(ms).toBeGreaterThanOrEqual(CAP_MS - 50);
      expect(ms).toBeLessThan(CAP_MS + SLACK_MS);
      expect(text).toBe(
        "No matching deferred tools found. Some MCP servers are still connecting: quarry. Their tools will become available shortly — try searching again. If you're looking for a capability rather than a specific tool name, try keywords that might match the server's purpose (e.g., 'slack message', 'calendar event'). Once you find a matching tool, call it directly — do not stop after searching.",
      );
      releaseConnect?.();
      await startup;
    },
    SLOW_CONNECT_MS + 2_000,
  );

  test(
    "stops waiting as soon as the turn is cancelled",
    async () => {
      const { startup } = await startupConnecting();
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 300);
      const { ms } = await searchNothing(cancel.signal);
      expect(ms).toBeLessThan(300 + SLACK_MS);
      releaseConnect?.();
      await startup;
    },
    SLOW_CONNECT_MS + 2_000,
  );
});
