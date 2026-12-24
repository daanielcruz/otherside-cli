import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeAllClients } from "@/kernel/mcp/index.ts";
import { type OAuthFlowOutcome, setMcpOAuthFlowStarterForTests } from "@/kernel/mcp/oauth/flow.ts";
import { loadOAuthRecord, patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import { syncMcpTools } from "@/kernel/mcp/runtime/manager.ts";
import { isErrno } from "@/kernel/std/errno.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { getTranscriptEntries, transcriptActions } from "@/store/transcript/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createMcpPanel } from "@/ui/panels/mcp/string-view.ts";

const WIDTH = 100;
/** A remote server that answers every request with 401. */
const REMOTE = "fixture-notes";
/** A local server that connects and offers one tool. */
const LOCAL = "fixture-files";
/** A local server whose process exits before it can connect. */
const BROKEN = "fixture-broken";

/** Speaks just enough MCP over stdio to connect and list one tool. */
const LOCAL_SERVER_SOURCE = `
import { createInterface } from "node:readline";
const tool = { name: "read_note", description: "Reads a fixture note.", inputSchema: { type: "object", properties: {} } };
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    return reply(message.id, {
      protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "fixture-files", version: "0.0.1" },
    });
  }
  if (message.method === "tools/list") return reply(message.id, { tools: [tool] });
  reply(message.id, {});
});
`;

let root: string;
let workspace: string;
let previousCwd: string;
let isolatedEnv: IsolatedTestEnv | undefined;
let protectedServer: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  previousCwd = process.cwd();
  root = realpathSync(mkdtempSync(join(tmpdir(), "mcp-panel-auth-")));
  workspace = join(root, "workspace");
  mkdirSync(workspace);
  writeFileSync(join(root, "local-server.ts"), LOCAL_SERVER_SOURCE);
  isolatedEnv = isolateTestEnv({ root, configDir: root, remoteHomeDir: root });
  process.chdir(workspace);
  protectedServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("unauthorized", { status: 401 }),
  });
  configureServers({ [REMOTE]: remoteServer() });
  transcriptActions.clear();
});

afterEach(async () => {
  setMcpOAuthFlowStarterForTests(null);
  await closeAllClients();
  await syncMcpTools(workspace);
  protectedServer.stop(true);
  transcriptActions.clear();
  process.chdir(previousCwd);
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  // A signaled Windows child can briefly retain its working-directory handle.
  const deadline = Date.now() + 1_000;
  while (true) {
    try {
      await rm(root, { recursive: true, force: true });
      break;
    } catch (error) {
      if (!isErrno(error, "EBUSY") || Date.now() >= deadline) throw error;
      await Bun.sleep(20);
    }
  }
});

function serverUrl(): string {
  return `http://127.0.0.1:${protectedServer.port}/mcp`;
}

function remoteServer(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { type: "http", url: serverUrl(), ...extra };
}

function localServer(): Record<string, unknown> {
  return { type: "stdio", command: process.execPath, args: [join(root, "local-server.ts")] };
}

function brokenServer(): Record<string, unknown> {
  return { type: "stdio", command: process.execPath, args: ["-e", "process.exit(3)"] };
}

function configureServers(servers: Record<string, unknown>, path = join(root, "mcp.json")): void {
  writeFileSync(path, JSON.stringify({ mcpServers: servers }));
}

function key(name: string): KeyEventData {
  return { name, ctrl: false, meta: false, shift: false } as KeyEventData;
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition not reached");
}

function transcript(): [string, string, boolean][] {
  return getTranscriptEntries().map((entry) => [
    entry.kind,
    entry.text,
    "isError" in entry && entry.isError === true,
  ]);
}

/**
 * Opens /mcp with the sign-in flow under the test's control, waits for the only
 * server's row to read `listStatus`, and opens that server's detail.
 */
async function openServerDetail(input: {
  listStatus: string;
  title: string;
  done?: Promise<OAuthFlowOutcome>;
}) {
  const done = input.done ?? new Promise<OAuthFlowOutcome>(() => {});
  setMcpOAuthFlowStarterForTests(async () => ({
    authUrl: "http://127.0.0.1:1/authorize",
    callbackPort: 1,
    submitCallbackUrl: () => {},
    checkCallbackUrl: () => undefined,
    done,
  }));
  let closes = 0;
  const panel = createMcpPanel(() => {
    closes += 1;
  });
  panel.mount?.({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
  const screen = () => panel.render(WIDTH).map((line) => stripAnsi(line).trimEnd());
  const shows = (text: string) => screen().some((line) => line.includes(text));
  await waitFor(() => shows(input.listStatus));
  panel.handleKey(key("return"));
  await waitFor(() => shows(input.title));
  return { panel, screen, shows, isClosed: () => closes > 0, closes: () => closes };
}

function openRemoteDetail(done?: Promise<OAuthFlowOutcome>) {
  return openServerDetail({
    listStatus: "needs authentication",
    title: "Fixture-notes MCP Server",
    ...(done ? { done } : {}),
  });
}

function openLocalDetail() {
  return openServerDetail({ listStatus: "1 tool", title: "Fixture-files MCP Server" });
}

describe("MCP panel sign-in", () => {
  test("a refused sign-in returns to the server with the reason above its menu", async () => {
    const { panel, screen, shows, isClosed } = await openRemoteDetail(
      Promise.resolve({ kind: "failed", reason: "OAuth error: access_denied" }),
    );

    panel.handleKey(key("return"));
    await waitFor(() => screen().includes("  Error: OAuth error: access_denied"));

    expect(shows("Fixture-notes MCP Server")).toBe(true);
    expect(shows("1. Authenticate")).toBe(true);
    expect(shows("to continue")).toBe(false);
    expect(isClosed()).toBe(false);
    expect(transcript()).toHaveLength(0);
    panel.unmount?.();
  });

  test("Esc abandons the sign-in and returns to the server it started from", async () => {
    const { panel, screen } = await openRemoteDetail(new Promise<OAuthFlowOutcome>(() => {}));

    panel.handleKey(key("return"));
    await waitFor(() => screen().includes("  Authenticating with fixture-notes…"));
    panel.handleKey(key("escape"));

    expect(screen()).toContain("  Fixture-notes MCP Server");
    expect(screen().join("\n")).not.toContain("OAuth error");
    panel.unmount?.();
  });

  test("a saved sign-in reconnects, then closes the panel and reports under /mcp", async () => {
    const { panel, isClosed } = await openRemoteDetail(
      Promise.resolve({ kind: "saved", expiresAt: 0 }),
    );

    panel.handleKey(key("return"));
    await waitFor(isClosed);

    expect(transcript()).toEqual([
      ["user", "/mcp", false],
      [
        "command_output",
        "Got new credentials, but fixture-notes rejected them on reconnect. Try re-authenticating, or restart otherside if it persists.",
        true,
      ],
    ]);
    panel.unmount?.();
  });
});

describe("MCP panel reconnect", () => {
  test("a server that connects again closes the panel and reports under /mcp", async () => {
    configureServers({ [LOCAL]: localServer() });
    const { panel, shows, isClosed } = await openLocalDetail();

    panel.handleKey(key("down"));
    expect(shows("❯ 2. Reconnect")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(isClosed);

    expect(transcript()).toEqual([
      ["user", "/mcp", false],
      ["command_output", "Reconnected to fixture-files.", false],
    ]);
    panel.unmount?.();
  });

  test("a server that fails to connect closes the panel and reports why", async () => {
    configureServers({ [BROKEN]: brokenServer() });
    const { panel, shows, isClosed } = await openServerDetail({
      listStatus: "✘ fixture-broken",
      title: "Fixture-broken MCP Server",
    });

    expect(shows("❯ 1. Reconnect")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(isClosed);

    const [anchor, line] = transcript();
    expect(anchor).toEqual(["user", "/mcp", false]);
    expect(line?.[0]).toBe("command_output");
    expect(line?.[1]).toStartWith("Failed to reconnect to fixture-broken");
    expect(line?.[2]).toBe(true);
    panel.unmount?.();
  });

  test("a server that wants a sign-in closes the panel and says how to authenticate", async () => {
    configureServers({ [REMOTE]: remoteServer({ headers: { Authorization: "Bearer fixture" } }) });
    const { panel, shows, isClosed } = await openRemoteDetail();

    expect(shows("❯ 1. Reconnect")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(isClosed);

    expect(transcript()).toEqual([
      ["user", "/mcp", false],
      [
        "command_output",
        "fixture-notes requires authentication. Use the 'Authenticate' option.",
        true,
      ],
    ]);
    panel.unmount?.();
  });

  test("Esc releases the panel at once, and the result is reported when it arrives", async () => {
    configureServers({ [REMOTE]: remoteServer({ headers: { Authorization: "Bearer fixture" } }) });
    const { panel, isClosed, closes } = await openRemoteDetail();

    panel.handleKey(key("return"));
    panel.handleKey(key("escape"));
    expect(isClosed()).toBe(true);
    expect(transcript()).toHaveLength(0);
    panel.unmount?.();
    await waitFor(() => transcript().length > 0);

    expect(transcript()).toEqual([
      ["user", "/mcp", false],
      [
        "command_output",
        "fixture-notes requires authentication. Use the 'Authenticate' option.",
        true,
      ],
    ]);
    expect(closes()).toBe(1);
  });
});

describe("MCP panel server changes", () => {
  test("Clear authentication forgets the sign-in, closes the panel, and reports under /mcp", async () => {
    await patchOAuthRecord(
      REMOTE,
      { token: { accessToken: "fixture-access", tokenType: "Bearer", obtainedAt: 1 } },
      serverUrl(),
    );
    const { panel, shows, isClosed } = await openRemoteDetail();
    expect(shows("❯ 3. Disable")).toBe(true);

    panel.handleKey(key("up"));
    expect(shows("❯ 2. Clear authentication")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(isClosed);

    expect(loadOAuthRecord(REMOTE, serverUrl())).toEqual({});
    expect(transcript()).toEqual([
      ["user", "/mcp", false],
      ["command_output", "Authentication cleared for fixture-notes.", false],
    ]);
    panel.unmount?.();
  });

  test("Disable returns to the server list, where the row reads disabled", async () => {
    configureServers({ [LOCAL]: localServer() });
    const { panel, shows, isClosed } = await openLocalDetail();

    panel.handleKey(key("up"));
    expect(shows("❯ 3. Disable")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(() => !shows("MCP Server") && shows("◯ fixture-files"));

    expect(isClosed()).toBe(false);
    expect(transcript()).toHaveLength(0);
    panel.unmount?.();
  });

  test("going back from a server meets the list again at its top", async () => {
    configureServers({ [BROKEN]: brokenServer(), [LOCAL]: localServer() });
    const panel = createMcpPanel(() => {});
    panel.mount?.({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
    const screen = () => panel.render(WIDTH).map((line) => stripAnsi(line).trimEnd());
    const shows = (text: string) => screen().some((line) => line.includes(text));
    await waitFor(() => shows("✔ fixture-files"));

    panel.handleKey(key("down"));
    expect(shows("❯ ✔ fixture-files")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(() => shows("Fixture-files MCP Server"));
    panel.handleKey(key("escape"));

    expect(shows("❯ ✘ fixture-broken")).toBe(true);
    panel.unmount?.();
  });

  test("a change that cannot be saved closes the panel and reports why", async () => {
    configureServers({ [LOCAL]: localServer() });
    mkdirSync(join(workspace, ".otherside"));
    writeFileSync(join(workspace, ".otherside", "settings.local.json"), "{ not json");
    const { panel, isClosed } = await openLocalDetail();

    panel.handleKey(key("up"));
    panel.handleKey(key("return"));
    await waitFor(isClosed);

    const [anchor, line] = transcript();
    expect(anchor).toEqual(["user", "/mcp", false]);
    expect(line?.[1]).toStartWith(
      'Failed to disable MCP server "fixture-files": Cannot modify invalid or unreadable settings file',
    );
    expect(line?.[2]).toBe(true);
    panel.unmount?.();
  });

  test("approving a project server returns to the list, where the server connects", async () => {
    writeFileSync(join(root, "mcp.json"), JSON.stringify({ mcpServers: {} }));
    configureServers({ [LOCAL]: localServer() }, join(workspace, ".mcp.json"));
    const { panel, shows, isClosed } = await openServerDetail({
      listStatus: "untrusted",
      title: "Fixture-files MCP Server",
    });

    expect(shows("❯ 1. Use this MCP server")).toBe(true);
    panel.handleKey(key("return"));
    await waitFor(() => shows("✔ fixture-files") && !shows("MCP Server"));

    expect(isClosed()).toBe(false);
    expect(transcript()).toHaveLength(0);
    panel.unmount?.();
  });
});
