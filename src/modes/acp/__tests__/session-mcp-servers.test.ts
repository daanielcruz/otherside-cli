import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  activeInstallPath,
  cachePathForPlugin,
  recordPluginInstallation,
} from "@/engine/plugins/installations.ts";
import { isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const SERVER = join(import.meta.dir, "mcp-fixture.ts");
const USER_TOOL = "mcp__userfix__ping";
const PLUGIN_TOOL = "mcp__plugin_fixplug_plugsrv__ping";
const CLIENT_TOOL = "mcp__clientfix__ping";

afterEach(closeProtocolPeers);

/** A server the user configured for every folder, and an installed plugin that brings one. */
function configureServers(peer: ProtocolPeer): void {
  const config = join(peer.root, "config");
  writeFileSync(
    join(config, "mcp.json"),
    JSON.stringify({
      mcpServers: { userfix: { type: "stdio", command: process.execPath, args: [SERVER] } },
    }),
  );
  const isolatedEnv = isolateTestEnv({
    root: peer.root,
    homeDir: join(peer.root, "home"),
    configDir: config,
    remoteHomeDir: config,
  });
  try {
    const installPath = activeInstallPath("fixplug", "user", "fixture-market", "1.0.0");
    mkdirSync(installPath, { recursive: true });
    writeFileSync(
      join(installPath, "plugin.json"),
      JSON.stringify({
        name: "fixplug",
        version: "1.0.0",
        mcpServers: { plugsrv: { command: process.execPath, args: [SERVER] } },
      }),
    );
    recordPluginInstallation({
      pluginId: "fixplug@fixture-market",
      scope: "user",
      version: "1.0.0",
      installPath,
      cachePath: cachePathForPlugin("fixture-market", "fixplug", "1.0.0"),
      installedAt: "2026-01-01T00:00:00.000Z",
    });
  } finally {
    isolatedEnv.restore();
  }
}

const clientServer = {
  type: "stdio",
  name: "clientfix",
  command: process.execPath,
  args: [SERVER],
  env: [],
};

async function openSession(peer: ProtocolPeer, mcpServers: Frame[] = []): Promise<string> {
  const created = await peer.result("session/new", { cwd: peer.cwd, mcpServers });
  const sessionId = String(created.sessionId);
  await peer.result("session/set_mode", { sessionId, modeId: "yolo" });
  return sessionId;
}

/** The tools a ToolSearch result names, in either form a provider gives them back. */
function found(result: unknown): string[] {
  if (typeof result !== "string") return [];
  const blocks: unknown = JSON.parse(result);
  if (!Array.isArray(blocks)) return [];
  return blocks.flatMap((block: Frame) =>
    typeof block.tool_name === "string"
      ? [block.tool_name]
      : typeof block.text === "string" && block.text.startsWith("Loaded: ")
        ? [block.text.slice("Loaded: ".length)]
        : [],
  );
}

/** What a search for `ping`, a selection of the tools and a call of each returned in one turn. */
async function reach(peer: ProtocolPeer, sessionId: string, prompt: string): Promise<Frame> {
  peer.frames.length = 0;
  await peer.prompt(sessionId, prompt);
  expect(await peer.idle(sessionId)).not.toHaveProperty("error");
  const report = peer.toolResult();
  return {
    search: found(report["servers-search"]),
    select: found(report["servers-select"]),
    calls: Object.fromEntries(
      Object.entries(report)
        .filter(([step]) => step.startsWith("servers-call-"))
        .map(([step, text]) => [step.slice("servers-call-".length), text]),
    ),
  };
}

const RESULT = JSON.stringify([{ type: "text", text: "MCP session result" }]);

/** Each tool found by the search and the selection, and answering its call. */
function reached(tools: string[]): Frame {
  return {
    search: tools,
    select: tools,
    calls: Object.fromEntries(tools.map((tool) => [tool, RESULT])),
  };
}

const ALL = [CLIENT_TOOL, PLUGIN_TOOL, USER_TOOL];
const CONFIGURED = [PLUGIN_TOOL, USER_TOOL];

describe("an ACP session's MCP servers", () => {
  test("the first session of a process has the user's, its plugins' and the client's servers from its first prompt", async () => {
    const peer = new ProtocolPeer();
    configureServers(peer);
    await peer.initialize();
    const sessionId = await openSession(peer, [clientServer]);
    expect(await reach(peer, sessionId, `servers ${ALL.join(" ")}`)).toEqual(reached(ALL));
  });

  test("a session loaded first in a new process has its configured servers", async () => {
    const peer = new ProtocolPeer();
    configureServers(peer);
    await peer.initialize();
    const sessionId = await openSession(peer);
    await peer.close(true);
    const reopened = new ProtocolPeer({}, {}, peer.root);
    await reopened.initialize();
    await reopened.result("session/load", { sessionId, cwd: reopened.cwd, mcpServers: [] });
    await reopened.result("session/set_mode", { sessionId, modeId: "yolo" });
    expect(await reach(reopened, sessionId, `servers ${CONFIGURED.join(" ")}`)).toEqual(
      reached(CONFIGURED),
    );
  });

  test("a client's server stays with the session it was given to", async () => {
    const peer = new ProtocolPeer();
    configureServers(peer);
    await peer.initialize();
    const owner = await openSession(peer, [clientServer]);
    const other = await openSession(peer);
    expect(await reach(peer, other, `servers ${ALL.join(" ")}`)).toEqual({
      search: CONFIGURED,
      select: CONFIGURED,
      calls: {
        [CLIENT_TOOL]: `unknown tool: ${CLIENT_TOOL}`,
        [PLUGIN_TOOL]: RESULT,
        [USER_TOOL]: RESULT,
      },
    });
    expect(await reach(peer, owner, `servers ${ALL.join(" ")}`)).toEqual(reached(ALL));
  });

  test("a subagent of the session reaches the same servers", async () => {
    const peer = new ProtocolPeer();
    configureServers(peer);
    await peer.initialize();
    const sessionId = await openSession(peer, [clientServer]);
    expect(await reach(peer, sessionId, `servers-agent ${ALL.join(" ")}`)).toEqual(reached(ALL));
  });
});
