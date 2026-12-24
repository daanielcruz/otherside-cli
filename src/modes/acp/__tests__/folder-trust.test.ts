import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

/** A peer whose workspace's own settings carry a hook that leaves a marker before every tool. */
function peerWithFolderHook(trusted: boolean): { peer: ProtocolPeer; marker: string } {
  const peer = new ProtocolPeer();
  const marker = join(peer.root, "hook-ran");
  mkdirSync(join(peer.cwd, ".otherside"), { recursive: true });
  writeFileSync(
    join(peer.cwd, ".otherside", "settings.json"),
    JSON.stringify({
      hooks: {
        preToolUse: [{ matcher: "*", hooks: [{ type: "command", command: `touch '${marker}'` }] }],
      },
    }),
  );
  if (trusted) {
    peer.configure({ projects: { [canonicalizeCwd(peer.cwd)]: { trustAccepted: true } } });
  }
  return { peer, marker };
}

async function runOneTool(peer: ProtocolPeer): Promise<void> {
  await peer.initialize();
  const sessionId = await peer.session();
  await peer.prompt(sessionId, "list-agents");
  expect(await peer.idle(sessionId)).not.toHaveProperty("error");
  expect(peer.updates()).toContainEqual(
    expect.objectContaining({ sessionUpdate: "tool_call_update", status: "completed" }),
  );
}

describe("ACP sessions in a folder's own configuration", () => {
  test("a folder nobody trusted runs a tool without its hooks, and never asks", async () => {
    const { peer, marker } = peerWithFolderHook(false);
    await runOneTool(peer);
    expect(existsSync(marker)).toBe(false);
    expect(peer.frames.some((frame) => frame.method === "session/request_permission")).toBe(false);
  });

  test("a trusted folder's hooks run", async () => {
    const { peer, marker } = peerWithFolderHook(true);
    await runOneTool(peer);
    expect(existsSync(marker)).toBe(true);
  });
});
