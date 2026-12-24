import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchServerNotices } from "@/engine/mcp/server-notices.ts";
import {
  type LoopbackMcpServer,
  type LoopbackServerOptions,
  startLoopbackMcpServer,
} from "@/kernel/mcp/__tests__/loopback-server.fixture.ts";
import {
  type SteppedClock,
  steppedClock,
  until,
} from "@/kernel/mcp/__tests__/stepped-clock.fixture.ts";
import { closeAllClients, dropClient, mcpServerStatuses } from "@/kernel/mcp/client/registry.ts";
import { loadEnabledMcpConfig } from "@/kernel/mcp/config.ts";
import { PROMPTS_CHANGED_NOTICE, TOOLS_CHANGED_NOTICE } from "@/kernel/mcp/protocol/constants.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { refreshMcpTools, setMcpToolRegistry, syncMcpTools } from "@/kernel/mcp/runtime/manager.ts";
import { setReconnectClockForTests } from "@/kernel/mcp/runtime/reconnect.ts";
import { disableMcpServer } from "@/kernel/mcp/server-settings.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolHandler } from "@/kernel/std/tool-contract.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const LOCAL_FIXTURE = join(import.meta.dir, "delayed-catalog.fixture.ts");
const SETTLE_MS = 5;
const TEST_TIMEOUT_MS = 20_000;
const HARBOR_BEACON = "mcp__harbor__beacon_status";
const HARBOR_TIDES = "mcp__harbor__tide_table";
const ALPHA_PROBE = "mcp__alpha__alpha_probe";
/** The listening stream is reopened this many times before the connection is taken as lost. */
const LISTEN_REOPENS = 2;

let root = "";
let previousConfigDir: string | undefined;
let stopWatching: () => void = () => {};
let clock: SteppedClock;
const servers: LoopbackMcpServer[] = [];
/** The tools offered to the model, in the order it was offered them. */
const catalog = new Map<string, ToolHandler>();
const removals: string[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-connection-recovery-"));
  mkdirSync(join(root, "user"), { recursive: true });
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "user");
  catalog.clear();
  removals.length = 0;
  clock = steppedClock();
  setReconnectClockForTests(clock.clock);
  // A name registered again keeps its place, as in the real registry.
  setMcpToolRegistry({
    register: (handler) => catalog.set(handler.schema.name, handler),
    registerWithNamespace: (_namespace, handler) => catalog.set(handler.schema.name, handler),
    unregister: (name) => {
      removals.push(name);
      catalog.delete(name);
    },
  });
  stopWatching = watchServerNotices(() => root, SETTLE_MS);
});

afterEach(async () => {
  stopWatching();
  await closeAllClients();
  writeConfig({});
  await refreshMcpTools(root);
  setReconnectClockForTests(null);
  setMcpToolRegistry({ register: () => {}, registerWithNamespace: () => {}, unregister: () => {} });
  for (const server of servers.splice(0)) await server.stop();
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  removeScratch(root);
});

function harbor(options: LoopbackServerOptions = {}): LoopbackMcpServer {
  const server = startLoopbackMcpServer(options);
  servers.push(server);
  return server;
}

function remote(server: LoopbackMcpServer): McpServerConfig {
  return { type: "http", url: server.url, headers: { Authorization: "Bearer fictional-token" } };
}

function local(toolName: string, exitWhenFile?: string): McpServerConfig {
  const env: Record<string, string> = { BASH_ENV: "", ENV: "", FIXTURE_TOOL_NAME: toolName };
  if (exitWhenFile !== undefined) env.FIXTURE_EXIT_WHEN_FILE = exitWhenFile;
  return { type: "stdio", command: process.execPath, args: ["--no-env-file", LOCAL_FIXTURE], env };
}

function writeConfig(mcpServers: Record<string, McpServerConfig>): void {
  writeFileSync(join(root, "user", "mcp.json"), JSON.stringify({ mcpServers }));
}

function statusOf(name: string): string | undefined {
  return mcpServerStatuses([name])[0]?.status;
}

function offered(): string[] {
  return [...catalog.keys()];
}

function sessionCtx(): RequestContext {
  return {
    provider: "zai",
    model: "glm-5-turbo",
    effort: null,
    permissionMode: "default",
    sessionId: "connection-recovery",
    cwd: root,
  };
}

/** Connects `harbor` and waits until its listening stream is open. */
async function connectHarbor(server: LoopbackMcpServer): Promise<void> {
  await refreshMcpTools(root);
  await until(() => server.openStreams() === 1, "the listening stream to open");
}

/**
 * Takes the server out of service and lets the connection find out: its
 * listening stream is reopened in vain, the connection is taken as lost, and
 * the first attempt to dial it again fails too.
 */
async function dropHarbor(server: LoopbackMcpServer): Promise<void> {
  server.goDown();
  await clock.passUntil(LISTEN_REOPENS);
  await until(() => clock.requested.length === LISTEN_REOPENS + 1, "the wait to dial again");
}

describe("an MCP connection that drops", () => {
  test(
    "a remote server keeps its tools in place while it is dialed again, and gets them back unmoved",
    async () => {
      const server = harbor({ tools: ["beacon_status", "tide_table"] });
      writeConfig({ alpha: local("alpha_probe"), harbor: remote(server) });
      await connectHarbor(server);
      const before = offered();
      expect(before).toEqual([ALPHA_PROBE, HARBOR_BEACON, HARBOR_TIDES]);

      await dropHarbor(server);
      await syncMcpTools(root);
      expect(statusOf("harbor")).toBe("pending");
      expect(offered()).toEqual(before);

      server.recover();
      await clock.passNext();
      await until(() => statusOf("harbor") === "connected", "the connection to come back");
      await syncMcpTools(root);

      expect(offered()).toEqual(before);
      expect(removals).toEqual([]);
      expect(server.count("tools/list")).toBe(2);
      expect(clock.requested).toEqual([1_000, 1_500, 1_000]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a remote server that stays down loses its tools after the last attempt",
    async () => {
      const server = harbor();
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);
      expect(offered()).toEqual([HARBOR_BEACON]);

      await dropHarbor(server);
      await clock.passUntil(LISTEN_REOPENS + 3);
      await syncMcpTools(root);
      expect(offered()).toEqual([HARBOR_BEACON]);

      await clock.passNext();
      await until(() => statusOf("harbor") === "failed", "the last attempt to fail");
      await syncMcpTools(root);

      expect(offered()).toEqual([]);
      expect(server.count("initialize")).toBe(1 + 5);
      expect(clock.requested).toEqual([1_000, 1_500, 1_000, 2_000, 4_000, 8_000]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a local server that exits loses its tools at once and is not started again",
    async () => {
      const exit = join(root, "exit.marker");
      writeConfig({ alpha: local("alpha_probe", exit) });
      await refreshMcpTools(root);
      expect(offered()).toEqual([ALPHA_PROBE]);

      writeFileSync(exit, "now");
      await until(() => statusOf("alpha") === "failed", "the process to end");
      await syncMcpTools(root);

      expect(offered()).toEqual([]);
      expect(clock.requested).toEqual([]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a server disabled while it is dialed again loses its tools at once and is dialed no further",
    async () => {
      const server = harbor();
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);
      await dropHarbor(server);
      const config = (await loadEnabledMcpConfig(root)).mcpServers.harbor;
      if (config === undefined) throw new Error("harbor is not configured");

      await disableMcpServer(root, "harbor");
      await dropClient("harbor", config);
      await syncMcpTools(root);
      expect(offered()).toEqual([]);

      const dialed = server.count("initialize");
      server.recover();
      await Bun.sleep(25);
      expect(clock.pending()).toBe(0);
      expect(server.count("initialize")).toBe(dialed);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a remote server's tool list over HTTP", () => {
  test(
    "a change announced ahead of a reply reaches the catalog",
    async () => {
      const server = harbor();
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);
      server.setTools(["beacon_status", "tide_table"]);
      server.interleaveBefore("tools/call", [{ jsonrpc: "2.0", method: TOOLS_CHANGED_NOTICE }]);

      const beacon = catalog.get(HARBOR_BEACON);
      if (beacon === undefined) throw new Error("the beacon tool is not offered");
      const result = await beacon.run(
        { id: "call-1", name: HARBOR_BEACON, input: {} },
        sessionCtx(),
      );

      expect(result.is_error).toBeUndefined();
      await until(() => catalog.has(HARBOR_TIDES), "the new tool to be offered");
      expect(offered()).toEqual([HARBOR_BEACON, HARBOR_TIDES]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a change announced on the listening stream reaches the catalog",
    async () => {
      const server = harbor();
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);

      server.setTools(["beacon_status", "tide_table"]);
      server.push({ jsonrpc: "2.0", method: TOOLS_CHANGED_NOTICE });

      await until(() => catalog.has(HARBOR_TIDES), "the new tool to be offered");
      expect(offered()).toEqual([HARBOR_BEACON, HARBOR_TIDES]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a listening stream that reopens has the tools read again, since a change may have gone unheard",
    async () => {
      const server = harbor();
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);

      server.setTools(["beacon_status", "tide_table"]);
      server.endStreams();
      expect(await clock.passNext()).toBe(1_000);

      await until(() => catalog.has(HARBOR_TIDES), "the new tool to be offered");
      expect(statusOf("harbor")).toBe("connected");
      expect(offered()).toEqual([HARBOR_BEACON, HARBOR_TIDES]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a change from a server that never declared tool list changes leaves its tools as listed",
    async () => {
      const server = harbor({ capabilities: { tools: {}, prompts: {} } });
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);
      await until(() => server.count("prompts/list") > 0, "the first read of its prompts");
      const promptReads = server.count("prompts/list");

      server.setTools(["beacon_status", "tide_table"]);
      server.push({ jsonrpc: "2.0", method: TOOLS_CHANGED_NOTICE });
      // Declared, so taken in: the catalog is read again after it.
      server.push({ jsonrpc: "2.0", method: PROMPTS_CHANGED_NOTICE });
      await until(() => server.count("prompts/list") > promptReads, "the prompts to be read again");
      await syncMcpTools(root);

      expect(offered()).toEqual([HARBOR_BEACON]);
      expect(server.count("tools/list")).toBe(1);
    },
    TEST_TIMEOUT_MS,
  );

  test.each([401, 500])(
    "a listing refused with HTTP %i keeps the tools offered before",
    async (status) => {
      const server = harbor();
      writeConfig({ harbor: remote(server) });
      await connectHarbor(server);

      server.failListing(status);
      server.push({ jsonrpc: "2.0", method: TOOLS_CHANGED_NOTICE });
      await until(() => server.count("tools/list") === 2, "the tools to be listed again");
      await syncMcpTools(root);

      expect(offered()).toEqual([HARBOR_BEACON]);
      expect(removals).toEqual([]);
      expect(statusOf("harbor")).toBe("connected");
    },
    TEST_TIMEOUT_MS,
  );
});
