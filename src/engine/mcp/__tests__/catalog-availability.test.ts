import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDefaultAllowSetForFork } from "@/engine/background/subagents/fork/profile.ts";
import { watchServerNotices } from "@/engine/mcp/server-notices.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { announceAvailability, sessionAvailability } from "@/engine/session/availability/index.ts";
import { ToolSearch } from "@/engine/tools/builtins/mcp/toolsearch.ts";
import { clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as tools from "@/engine/tools/registry.ts";
import { assembleProviderTurn } from "@/engine/translator/assemble.ts";
import type { ProviderTurn } from "@/engine/translator/types.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import {
  type LoopbackMcpServer,
  startLoopbackMcpServer,
} from "@/kernel/mcp/__tests__/loopback-server.fixture.ts";
import {
  type SteppedClock,
  steppedClock,
  until,
} from "@/kernel/mcp/__tests__/stepped-clock.fixture.ts";
import {
  closeAllClients,
  dropClient,
  inspectServer,
  mcpServerStatuses,
} from "@/kernel/mcp/client/registry.ts";
import { loadEnabledMcpConfig } from "@/kernel/mcp/config.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { refreshMcpTools, setMcpToolRegistry, syncMcpTools } from "@/kernel/mcp/runtime/manager.ts";
import { setReconnectClockForTests } from "@/kernel/mcp/runtime/reconnect.ts";
import { disableMcpServer } from "@/kernel/mcp/server-settings.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const FIXTURE = join(import.meta.dir, "delayed-catalog.fixture.ts");
const LANTERN_TOOL = "mcp__lantern__lantern_lookup";
const SETTLE_MS = 10;
const CHANGE_DEADLINE_MS = 4_000;
const TEST_TIMEOUT_MS = 20_000;

interface FixtureServer {
  toolName?: string;
  publishWhenFile?: string;
  onlineWhenFile?: string;
  exitWhenFile?: string;
}

let root = "";
let previousConfigDir: string | undefined;
let stopWatching: () => void = () => {};

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
  setMcpToolRegistry(tools);
});

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-catalog-availability-"));
  mkdirSync(join(root, "user"), { recursive: true });
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "user");
  clearDeferredAnnouncements();
  stopWatching = watchServerNotices(() => root, SETTLE_MS);
});

afterEach(async () => {
  stopWatching();
  await closeAllClients();
  writeServers({});
  await refreshMcpTools(root);
  clearDeferredAnnouncements();
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  removeScratch(root);
});

function fixtureServer(server: FixtureServer): McpServerConfig {
  const env: Record<string, string> = { BASH_ENV: "", ENV: "" };
  if (server.toolName !== undefined) env.FIXTURE_TOOL_NAME = server.toolName;
  if (server.publishWhenFile !== undefined) env.FIXTURE_PUBLISH_WHEN_FILE = server.publishWhenFile;
  if (server.onlineWhenFile !== undefined) env.FIXTURE_ONLINE_WHEN_FILE = server.onlineWhenFile;
  if (server.exitWhenFile !== undefined) env.FIXTURE_EXIT_WHEN_FILE = server.exitWhenFile;
  return { type: "stdio", command: process.execPath, args: ["--no-env-file", FIXTURE], env };
}

function writeServers(servers: Record<string, FixtureServer>): void {
  const mcpServers = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [name, fixtureServer(server)]),
  );
  writeFileSync(join(root, "user", "mcp.json"), JSON.stringify({ mcpServers }));
}

function marker(name: string): string {
  return join(root, `${name}.marker`);
}

function touch(path: string): void {
  writeFileSync(path, "ready");
}

/** Connects a server the way the /mcp panel does when it lists it. */
async function connectFromPanel(name: string): Promise<void> {
  const config = (await loadEnabledMcpConfig(root)).mcpServers[name];
  if (config === undefined) throw new Error(`${name} is not configured`);
  const inspection = await inspectServer(name, config);
  expect(inspection.status).toBe("connected");
}

function sessionCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "zai",
    model: "glm-5-turbo",
    effort: null,
    permissionMode: "default",
    sessionId: "catalog-availability",
    cwd: root,
    ...overrides,
  };
}

async function selects(name: string, ctx: RequestContext = sessionCtx()): Promise<boolean> {
  const result = await ToolSearch.run(
    { id: "search", name: "ToolSearch", input: { query: `select:${name}` } },
    ctx,
  );
  return (
    Array.isArray(result.content) &&
    result.content.some((block) => "tool_name" in block && block.tool_name === name)
  );
}

function assembledTurn(messages: Message[] = opening()): ProviderTurn {
  return assembleProviderTurn({
    ctx: sessionCtx(),
    provider: providers.get("zai"),
    messages,
    injections: makeQueue(),
    config: DEFAULT_CONFIG,
    currentDate: "2026-01-01",
  });
}

function opening(): Message[] {
  return [{ role: "user", content: [{ type: "text", text: "Hello there." }] }];
}

/** What a conversation that has heard nothing yet would be told next round. */
function announcedNames(ctx: RequestContext = sessionCtx()): string[] {
  const declared = assembledTurn().tools.map((tool) => tool.name);
  const notice = announceAvailability(opening(), sessionAvailability(ctx, declared));
  return [...(notice?.builtinTools?.added ?? []), ...(notice?.serverTools?.added ?? [])];
}

/** What the model reads in these messages. */
function textOf(messages: readonly Message[]): string {
  return messages
    .flatMap((message) => message.content)
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

function announces(name: string): boolean {
  return announcedNames().includes(name);
}

/** One round of a conversation as the turn loop runs it: the notice joins its end, then it is sent. */
function round(messages: Message[]): ProviderTurn {
  const declared = assembledTurn(messages).tools.map((tool) => tool.name);
  announceAvailability(messages, sessionAvailability(sessionCtx(), declared));
  return assembledTurn(messages);
}

async function eventually(condition: () => boolean | Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + CHANGE_DEADLINE_MS;
  while (Date.now() < deadline) {
    if (await condition()) return true;
    await Bun.sleep(20);
  }
  return condition();
}

describe("MCP tools offered to the model", () => {
  test(
    "a server that comes online after the session started is found once the panel connects it",
    async () => {
      writeServers({ lantern: { onlineWhenFile: marker("online") } });
      await refreshMcpTools(root);
      expect(announces(LANTERN_TOOL)).toBe(false);
      expect(await selects(LANTERN_TOOL)).toBe(false);

      touch(marker("online"));
      await connectFromPanel("lantern");

      expect(await eventually(() => announces(LANTERN_TOOL))).toBe(true);
      expect(await selects(LANTERN_TOOL)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a tool a server publishes after connecting is found once it says its list changed",
    async () => {
      writeServers({ lantern: { publishWhenFile: marker("publish") } });
      await refreshMcpTools(root);
      expect(await selects(LANTERN_TOOL)).toBe(false);

      touch(marker("publish"));

      expect(await eventually(() => announces(LANTERN_TOOL))).toBe(true);
      expect(await selects(LANTERN_TOOL)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a server that goes down stops being offered, declared or announced",
    async () => {
      writeServers({ lantern: { exitWhenFile: marker("exit") } });
      await refreshMcpTools(root);
      expect(await selects(LANTERN_TOOL)).toBe(true);
      expect(assembledTurn().tools.map((tool) => tool.name)).toContain(LANTERN_TOOL);

      touch(marker("exit"));

      expect(await eventually(() => !announces(LANTERN_TOOL))).toBe(true);
      expect(await selects(LANTERN_TOOL)).toBe(false);
      expect(assembledTurn().tools.map((tool) => tool.name)).not.toContain(LANTERN_TOOL);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a server disabled while connected stops being offered",
    async () => {
      writeServers({ lantern: {} });
      await refreshMcpTools(root);
      expect(announces(LANTERN_TOOL)).toBe(true);

      const config = (await loadEnabledMcpConfig(root)).mcpServers.lantern!;
      await disableMcpServer(root, "lantern");
      await dropClient("lantern", config);

      expect(await eventually(() => !announces(LANTERN_TOOL))).toBe(true);
      expect(await selects(LANTERN_TOOL)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a reconnect that changes nothing keeps the request identical and announces nothing",
    async () => {
      writeServers({ lantern: {} });
      await refreshMcpTools(root);
      expect(await selects(LANTERN_TOOL)).toBe(true);
      const conversation = opening();
      const before = JSON.stringify(round(conversation));

      const config = (await loadEnabledMcpConfig(root)).mcpServers.lantern!;
      await dropClient("lantern", config);
      await eventually(() => !announces(LANTERN_TOOL));
      await connectFromPanel("lantern");
      expect(await eventually(() => announces(LANTERN_TOOL))).toBe(true);
      expect(JSON.stringify(round(conversation))).toBe(before);

      await refreshMcpTools(root);
      expect(JSON.stringify(round(conversation))).toBe(before);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a server that connects later is one notice at the end and never moves the start of the request",
    async () => {
      writeServers({
        zeta: { toolName: "zeta_probe" },
        alpha: { toolName: "alpha_probe", onlineWhenFile: marker("alpha-online") },
      });
      await refreshMcpTools(root);
      expect(await selects("mcp__zeta__zeta_probe")).toBe(true);
      const conversation = opening();
      const before = round(conversation);
      const sentBefore = structuredClone(before.messages);
      expect(JSON.stringify(sentBefore)).not.toContain("mcp__alpha__alpha_probe");

      touch(marker("alpha-online"));
      await connectFromPanel("alpha");
      expect(await eventually(() => announces("mcp__alpha__alpha_probe"))).toBe(true);
      conversation.push({ role: "assistant", content: [{ type: "text", text: "Hello." }] });
      conversation.push({ role: "user", content: [{ type: "text", text: "What else is there?" }] });
      const after = round(conversation);

      expect(after.tools).toEqual(before.tools);
      expect(after.harness.systemBlocks).toEqual(before.harness.systemBlocks);
      expect(after.messages.slice(0, sentBefore.length - 1)).toEqual(sentBefore.slice(0, -1));
      const added = textOf(after.messages.slice(sentBefore.length));
      expect(added.split("mcp__alpha__alpha_probe")).toHaveLength(2);
      expect(added.indexOf("mcp__alpha__alpha_probe")).toBeGreaterThan(
        added.indexOf("What else is there?"),
      );

      expect(await selects("mcp__alpha__alpha_probe")).toBe(true);
      const loaded = assembledTurn().tools.map((tool) => tool.name);
      expect(loaded.slice(0, before.tools.length)).toEqual(before.tools.map((tool) => tool.name));
      expect(loaded.at(-1)).toBe("mcp__alpha__alpha_probe");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a subagent finds a server that arrived after the session started, and loses it with the server",
    async () => {
      writeServers({
        lantern: { onlineWhenFile: marker("online"), exitWhenFile: marker("exit") },
      });
      await refreshMcpTools(root);
      touch(marker("online"));
      await connectFromPanel("lantern");
      expect(await eventually(() => announces(LANTERN_TOOL))).toBe(true);

      const subagent = sessionCtx({ agentOwnerId: "subagent-lantern" });
      const forkCtx = {
        ...subagent,
        forkAllowSet: resolveDefaultAllowSetForFork("subagent", subagent),
      };
      expect(await selects(LANTERN_TOOL, forkCtx)).toBe(true);

      touch(marker("exit"));
      expect(await eventually(() => !announces(LANTERN_TOOL))).toBe(true);
      expect(await selects(LANTERN_TOOL, forkCtx)).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});

describe("a remote server dialed again after a drop", () => {
  const HARBOR_BEACON = "mcp__harbor__beacon_status";
  /** The listening stream is reopened this many times before the connection is taken as lost. */
  const LISTEN_REOPENS = 2;
  let clock: SteppedClock;
  let server: LoopbackMcpServer | null = null;

  beforeEach(() => {
    clock = steppedClock();
    setReconnectClockForTests(clock.clock);
  });

  afterEach(async () => {
    setReconnectClockForTests(null);
    await server?.stop();
    server = null;
  });

  function writeRemote(harbor: LoopbackMcpServer): void {
    const harborConfig: McpServerConfig = {
      type: "http",
      url: harbor.url,
      headers: { Authorization: "Bearer fictional-token" },
    };
    writeFileSync(
      join(root, "user", "mcp.json"),
      JSON.stringify({ mcpServers: { harbor: harborConfig } }),
    );
  }

  function statusOf(name: string): string | undefined {
    return mcpServerStatuses([name])[0]?.status;
  }

  test(
    "is announced as connecting at the end with its tools kept, and settling says nothing",
    async () => {
      const harbor = startLoopbackMcpServer();
      server = harbor;
      writeRemote(harbor);
      await refreshMcpTools(root);
      await until(() => harbor.openStreams() === 1, "the listening stream to open");
      const conversation = opening();
      const first = round(conversation);
      const sentFirst = structuredClone(first.messages);
      expect(textOf(sentFirst)).toContain(HARBOR_BEACON);
      expect(textOf(sentFirst)).not.toContain("WaitForMcpServers");
      expect(textOf(sentFirst)).not.toContain("still connecting");

      harbor.goDown();
      await clock.passUntil(LISTEN_REOPENS);
      await until(() => clock.requested.length === LISTEN_REOPENS + 1, "the wait to dial again");
      await syncMcpTools(root);
      expect(statusOf("harbor")).toBe("pending");
      conversation.push({ role: "assistant", content: [{ type: "text", text: "Hello." }] });
      conversation.push({ role: "user", content: [{ type: "text", text: "Check the beacon." }] });
      const pending = round(conversation);
      const sentPending = structuredClone(pending.messages);

      expect(pending.harness.systemBlocks).toEqual(first.harness.systemBlocks);
      expect(sentPending.slice(0, sentFirst.length - 1)).toEqual(sentFirst.slice(0, -1));
      const whilePending = textOf(sentPending.slice(sentFirst.length));
      expect(whilePending.indexOf("still connecting")).toBeGreaterThan(
        whilePending.indexOf("Check the beacon."),
      );
      expect(whilePending).toContain(
        "The following MCP servers are still connecting — their tools (typically named mcp__<server>__*) are not yet available but will appear shortly:\nharbor\n\nIf the user's request might be served by one of these servers (even if they didn't name it explicitly), call ToolSearch with a relevant keyword — ToolSearch will wait for connecting servers and search their tools once available.",
      );
      // Its tools stay offered while it is dialed again, so they are not announced gone,
      // and searching is the way to wait, so no wait tool is announced.
      expect(whilePending).not.toContain("no longer available");
      expect(whilePending).not.toContain("WaitForMcpServers");

      harbor.recover();
      await clock.passNext();
      await until(() => statusOf("harbor") === "connected", "the connection to come back");
      await syncMcpTools(root);
      conversation.push({ role: "assistant", content: [{ type: "text", text: "Waiting." }] });
      conversation.push({ role: "user", content: [{ type: "text", text: "And now?" }] });
      const settled = round(conversation);

      expect(settled.harness.systemBlocks).toEqual(first.harness.systemBlocks);
      expect(settled.messages.slice(0, sentPending.length - 1)).toEqual(sentPending.slice(0, -1));
      expect(textOf(settled.messages.slice(sentPending.length))).not.toContain("system-reminder");
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "a search that finds nothing waits for a connecting server and finds its tool",
    async () => {
      const harbor = startLoopbackMcpServer();
      server = harbor;
      writeRemote(harbor);
      await refreshMcpTools(root);
      await until(() => harbor.openStreams() === 1, "the listening stream to open");
      harbor.goDown();
      await clock.passUntil(LISTEN_REOPENS);
      await until(() => clock.requested.length === LISTEN_REOPENS + 1, "the wait to dial again");
      await dropClient("harbor", {
        type: "http",
        url: harbor.url,
        headers: { Authorization: "Bearer fictional-token" },
      });
      await syncMcpTools(root);
      expect(await selects(HARBOR_BEACON)).toBe(false);

      const reconnecting = refreshMcpTools(root);
      await until(() => clock.pending() > 0, "the server to wait before dialing again");
      expect(statusOf("harbor")).toBe("pending");
      // The search starts while the server is still connecting; it comes back meanwhile.
      const searching = selects(HARBOR_BEACON);
      harbor.recover();
      await clock.passNext();
      expect(await searching).toBe(true);
      await reconnecting;
    },
    TEST_TIMEOUT_MS,
  );
});
