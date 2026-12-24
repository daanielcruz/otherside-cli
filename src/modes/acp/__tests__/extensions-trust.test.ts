import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isPathTrusted, setPathTrusted } from "@/kernel/config/project-trust.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

/** Long enough for a change to settle and be sent; short enough to keep the test quick. */
const QUIET_MS = 600;

function trustChanges(peer: ProtocolPeer, from: number): Frame[] {
  return peer.frames
    .slice(from)
    .filter((frame) => frame.method === "_otherside/ext_changed")
    .map((frame) => (isRecord(frame.params) ? frame.params : {}))
    .filter((params) => params.area === "trust");
}

/** An agent whose connection follows the trust of its workspace, which carries one hook. */
async function followingPeer(): Promise<ProtocolPeer> {
  const peer = new ProtocolPeer();
  mkdirSync(join(peer.cwd, ".otherside"), { recursive: true });
  writeFileSync(
    join(peer.cwd, ".otherside", "settings.json"),
    JSON.stringify({ hooks: { stop: [{ type: "command", command: "echo stopped" }] } }),
  );
  await peer.initialize();
  await peer.result("_otherside/ext_list", { area: "trust", directory: peer.cwd });
  await Bun.sleep(QUIET_MS);
  return peer;
}

/** Runs `work` in this test process against the peer's configuration, as another process would. */
async function asProcessOf<T>(peer: ProtocolPeer, work: () => T | Promise<T>): Promise<T> {
  const previous = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(peer.root, "config");
  try {
    return await work();
  } finally {
    if (previous === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previous;
  }
}

/** Trusts `directory` through the trust area of `peer`, confirming what it shows. */
async function trustThrough(peer: ProtocolPeer, directory: string): Promise<Frame> {
  const request = { area: "trust", action: "trust", directory };
  const asked = await peer.result("_otherside/ext_action", request);
  if (!isRecord(asked.confirmation)) throw new Error(JSON.stringify(asked));
  return peer.result("_otherside/ext_action", { ...request, confirm: asked.confirmation.token });
}

describe("the trust area over ACP", () => {
  afterEach(closeProtocolPeers);

  test("trust written by another process tells the client every trust list changed", async () => {
    const peer = await followingPeer();
    const from = peer.frames.length;

    await asProcessOf(peer, () => setPathTrusted(peer.cwd));
    await peer.wait((frame) => trustChanges(peer, from).length > 0 && peer.frames.includes(frame));
    // The window for a duplicate opens once the notice arrived, not at the write.
    await Bun.sleep(QUIET_MS);

    expect(trustChanges(peer, from)).toEqual([{ area: "trust" }]);
  });

  test("trusting through the area confirms, trusts and applies the folder's rows", async () => {
    const peer = await followingPeer();
    const listed = await peer.result("_otherside/ext_list", {
      area: "trust",
      directory: peer.cwd,
    });
    expect(listed.rows).toEqual([expect.objectContaining({ title: "1 hook" })]);

    // The outcome names where the trust is kept: the folder with its links resolved.
    expect(await trustThrough(peer, peer.cwd)).toEqual({
      outcome: "done",
      message: `Trusted ${realpathSync(peer.cwd)}.`,
      reload: true,
    });

    const after = await peer.result("_otherside/ext_list", { area: "trust", directory: peer.cwd });
    expect(after.rows).toEqual([
      expect.objectContaining({ state: { tone: "ok", label: "Applied" } }),
    ]);
    expect(await asProcessOf(peer, () => isPathTrusted(peer.cwd))).toBe(true);
  });

  test("an agent file in the folder changing tells the client to read its trust again", async () => {
    const peer = await followingPeer();
    mkdirSync(join(peer.cwd, ".otherside", "agents"));
    await Bun.sleep(QUIET_MS);
    const from = peer.frames.length;

    writeFileSync(
      join(peer.cwd, ".otherside", "agents", "reviewer.md"),
      "---\ndescription: Reviews\npermissionMode: yolo\n---\nReview.\n",
    );
    await Bun.sleep(QUIET_MS);

    expect(trustChanges(peer, from)).toEqual([{ area: "trust", directory: peer.cwd }]);
  });

  test("another area's list sends the client to the trust area while the folder is untrusted", async () => {
    const peer = await followingPeer();
    const list = await peer.result("_otherside/ext_list", { area: "mcp", directory: peer.cwd });
    expect((list.notices as Frame[])[0]).toMatchObject({
      tone: "blocked",
      action: { id: "review_trust" },
    });
    expect(
      await peer.result("_otherside/ext_action", {
        area: "mcp",
        action: "review_trust",
        directory: peer.cwd,
      }),
    ).toEqual({ outcome: "done", show: { area: "trust" }, reload: false });
  });

  test("without a directory, lists the folders the client names beside the saved ones", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();

    const list = await peer.result("_otherside/ext_list", {
      area: "trust",
      folders: [peer.cwd],
    });
    expect(list.rows).toEqual([
      expect.objectContaining({
        id: realpathSync(peer.cwd),
        kind: "trust_folder",
        state: { tone: "off", label: "Not trusted" },
      }),
    ]);

    const refused = await peer.request("_otherside/ext_list", {
      area: "trust",
      folders: ["relative/folder"],
    });
    expect(refused.error).toMatchObject({ code: -32602 });
  });
});
