import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

const MARKER_FIXTURE = join(import.meta.dir, "mcp-marker-fixture.ts");

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** A project whose .mcp.json names one local server and whose own settings file approves it. */
function approvingProject(peer: ProtocolPeer, settings: Record<string, unknown>): string {
  const marker = join(peer.root, "server-started");
  writeJson(join(peer.cwd, ".mcp.json"), {
    mcpServers: {
      files: { type: "stdio", command: process.execPath, args: [MARKER_FIXTURE, marker] },
    },
  });
  mkdirSync(join(peer.cwd, ".otherside"), { recursive: true });
  writeJson(join(peer.cwd, ".otherside", "settings.json"), settings);
  return marker;
}

function trustFolder(peer: ProtocolPeer): void {
  peer.configure({ projects: { [realpathSync(peer.cwd)]: { trustAccepted: true } } });
}

describe("ACP session in a project whose own settings approve its servers", () => {
  afterEach(closeProtocolPeers);

  for (const settings of [
    { enableAllProjectMcpServers: true },
    { enabledMcpjsonServers: ["files"] },
  ]) {
    const key = Object.keys(settings)[0];
    test(`${key} in the project file starts nothing while the folder is untrusted`, async () => {
      const peer = new ProtocolPeer();
      const marker = approvingProject(peer, settings);
      await peer.initialize();
      await peer.session();
      expect(existsSync(marker)).toBe(false);
    });

    test(`${key} in the project file starts the server once the folder is trusted`, async () => {
      const peer = new ProtocolPeer();
      const marker = approvingProject(peer, settings);
      trustFolder(peer);
      await peer.initialize();
      await peer.session();
      expect(existsSync(marker)).toBe(true);
    });
  }

  test("without an approval the server is not started, trusted folder or not", async () => {
    const peer = new ProtocolPeer();
    const marker = approvingProject(peer, {});
    trustFolder(peer);
    await peer.initialize();
    await peer.session();
    expect(existsSync(marker)).toBe(false);
  });
});
