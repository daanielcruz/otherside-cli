import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

const QUIET_MS = 600;

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function changes(peer: ProtocolPeer, from: number): Frame[] {
  return peer.frames
    .slice(from)
    .filter((frame) => frame.method === "_otherside/ext_changed")
    .map((frame) => (isRecord(frame.params) ? frame.params : {}));
}

/** An agent whose connection follows the user's own things and the peer's workspace. */
async function followingPeer(): Promise<ProtocolPeer> {
  const peer = new ProtocolPeer();
  mkdirSync(join(peer.cwd, ".otherside"), { recursive: true });
  mkdirSync(join(peer.root, "config", "plugins"), { recursive: true });
  await peer.initialize();
  await peer.result("_otherside/ext_list", { area: "mcp", directory: peer.cwd });
  await Bun.sleep(QUIET_MS);
  return peer;
}

describe("ACP extension lists follow their files", () => {
  afterEach(closeProtocolPeers);

  test("the agent's own write sends one change for each area it affects", async () => {
    const peer = await followingPeer();
    writeJson(join(peer.cwd, ".otherside", "settings.local.json"), {
      mcpServers: { files: { command: "fixture-files" } },
    });
    await Bun.sleep(QUIET_MS);
    const list = await peer.result("_otherside/ext_list", { area: "mcp", directory: peer.cwd });
    const row = (list.rows as Frame[])[0]!;
    const from = peer.frames.length;
    expect(
      await peer.result("_otherside/ext_action", {
        area: "mcp",
        action: "disable",
        id: row.id,
        directory: peer.cwd,
      }),
    ).toEqual({ outcome: "done", reload: true });
    await Bun.sleep(QUIET_MS);
    expect(changes(peer, from)).toEqual([
      { area: "mcp", directory: peer.cwd },
      { area: "trust", directory: peer.cwd },
    ]);
  });

  test("another process's edit of each watched file sends one change for each area of its scope", async () => {
    const peer = await followingPeer();
    const config = join(peer.root, "config");
    const mcp = { area: "mcp", directory: peer.cwd };
    const trust = { area: "trust", directory: peer.cwd };
    const cases: Array<[string, Frame[]]> = [
      [join(peer.cwd, ".mcp.json"), [mcp]],
      [join(peer.cwd, ".otherside", "settings.json"), [mcp, trust]],
      [join(peer.cwd, ".otherside", "settings.local.json"), [mcp, trust]],
      [join(config, "mcp.json"), [{ area: "mcp" }]],
      [join(config, ".mcp.json"), [{ area: "mcp" }]],
      [join(config, "settings.json"), [{ area: "mcp" }, { area: "trust" }]],
      [join(config, "managed-settings.json"), [{ area: "mcp" }]],
      [join(config, "plugins", "installed_plugins.json"), [{ area: "mcp" }]],
      [join(config, "credentials.json"), [{ area: "mcp" }]],
    ];
    for (const [path, expected] of cases) {
      const from = peer.frames.length;
      writeJson(path, { edited: path });
      const last = expected.at(-1)!;
      await peer.wait(
        (frame) =>
          peer.frames.indexOf(frame) >= from &&
          frame.method === "_otherside/ext_changed" &&
          isRecord(frame.params) &&
          frame.params.area === last.area &&
          frame.params.directory === last.directory,
      );
      // Start the duplicate detection window after delivery, not after the filesystem write.
      await Bun.sleep(QUIET_MS);
      expect({ path, changes: changes(peer, from) }).toEqual({ path, changes: expected });
    }
  }, 15_000);

  test("a folder created after the list is followed once it appears", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    await peer.result("_otherside/ext_list", { area: "mcp", directory: peer.cwd });
    await Bun.sleep(QUIET_MS);
    mkdirSync(join(peer.cwd, ".otherside"));
    await Bun.sleep(QUIET_MS);
    const from = peer.frames.length;
    writeJson(join(peer.cwd, ".otherside", "settings.local.json"), { theme: "dark" });
    await Bun.sleep(QUIET_MS);
    expect(changes(peer, from)).toEqual([
      { area: "mcp", directory: peer.cwd },
      { area: "trust", directory: peer.cwd },
    ]);
  });
});
