import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { markImported } from "@/engine/import/__tests__/ledger-fixture.ts";
import { readLedger } from "@/engine/import/ledger.ts";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

/** A stored session of the peer's workspace that its project's ledger lists as imported. */
async function importedSession(peer: ProtocolPeer): Promise<string> {
  await peer.initialize();
  const sessionId = await peer.session();
  await peer.result("session/close", { sessionId });
  withPeerStore(peer, () => markImported(peer.cwd, [sessionId]));
  return sessionId;
}

function withPeerStore<T>(peer: ProtocolPeer, read: () => T): T {
  const saved = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(peer.root, "config");
  try {
    return read();
  } finally {
    if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = saved;
  }
}

describe("ACP and imported sessions", () => {
  test.each([
    "session/load",
    "session/resume",
  ])("refuses %s of an imported session and leaves it unwritten", async (method) => {
    const peer = new ProtocolPeer();
    const sessionId = await importedSession(peer);
    const before = JSON.stringify(peer.records(sessionId));

    const refused = await peer.request(method, { sessionId, cwd: peer.cwd, mcpServers: [] });

    expect(refused.error).toEqual({
      code: -32600,
      message: "Imported sessions are continued in a copy: use session/fork.",
      data: { reason: "imported" },
    });
    expect(JSON.stringify(peer.records(sessionId))).toBe(before);
  });

  test("continues an imported session in the copy its ledger records", async () => {
    const peer = new ProtocolPeer();
    const sessionId = await importedSession(peer);

    const forked = await peer.result("session/fork", { sessionId, cwd: peer.cwd, mcpServers: [] });

    expect(forked.sessionId).not.toBe(sessionId);
    expect(withPeerStore(peer, () => readLedger(peer.cwd)?.continuations)).toMatchObject([
      { sourceId: sessionId, sessionId: forked.sessionId },
    ]);
  });

  test("refuses to rename or archive an imported session", async () => {
    const peer = new ProtocolPeer();
    const sessionId = await importedSession(peer);

    const refused = await peer.request("_otherside/session_update", { sessionId, archived: true });

    expect(refused.error).toMatchObject({ code: -32600, data: { reason: "imported" } });
  });

  test("deletes an imported session and its ledger entry", async () => {
    const peer = new ProtocolPeer();
    const sessionId = await importedSession(peer);

    expect(await peer.result("session/delete", { sessionId })).toEqual({});

    expect(withPeerStore(peer, () => readLedger(peer.cwd)?.items)).toEqual([]);
  });
});
