import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

const holders: ProtocolPeer[] = [];

afterEach(async () => {
  for (const holder of holders.splice(0)) await holder.close(true);
  await closeProtocolPeers();
});

function transcriptPath(peer: ProtocolPeer, sessionId: string): string {
  const path = (readdirSync(peer.root, { recursive: true, encoding: "utf8" }) as string[]).find(
    (entry) => entry.endsWith(`${sessionId}.jsonl`),
  );
  if (!path) throw new Error("Missing session transcript");
  return join(peer.root, path);
}

describe("ACP session delete", () => {
  test.each([1, 2])("advertises session/delete on protocol %i", async (version) => {
    const peer = new ProtocolPeer();
    const initialized = await peer.initialize(version);
    if (version === 1)
      expect(initialized.agentCapabilities).toMatchObject({ sessionCapabilities: { delete: {} } });
    else expect(initialized.capabilities).toMatchObject({ session: { delete: {} } });
  });

  test("removes a closed session with its sidecars and leaves the others", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const doomed = await peer.session();
    const kept = await peer.session();
    await peer.result("session/close", { sessionId: doomed });
    const path = transcriptPath(peer, doomed);
    const sidecar = join(dirname(path), doomed, "subagents", "agent-fixture.jsonl");
    mkdirSync(dirname(sidecar), { recursive: true });
    writeFileSync(sidecar, "{}\n");

    expect(await peer.result("session/delete", { sessionId: doomed })).toEqual({});

    expect(existsSync(path)).toBe(false);
    expect(existsSync(join(dirname(path), doomed))).toBe(false);
    expect(existsSync(transcriptPath(peer, kept))).toBe(true);
    const listed = await peer.result("session/list", { cwd: peer.cwd });
    expect(listed.sessions).toMatchObject([{ sessionId: kept }]);
  });

  test("refuses a session another process holds and names the holder", async () => {
    const peer = new ProtocolPeer();
    const holder = new ProtocolPeer({}, {}, peer.root);
    holders.push(holder);
    await peer.initialize();
    await holder.initialize();
    const held = await holder.session();

    const refused = await peer.request("session/delete", { sessionId: held });

    expect(refused.error).toEqual({
      code: -32600,
      message: "Session is open in another process.",
      data: {
        reason: "live",
        holder: {
          client: "acp",
          clientName: "test-client",
          pid: holder.child.pid,
          status: "idle",
          self: false,
        },
      },
    });
    expect(existsSync(transcriptPath(holder, held))).toBe(true);
  });

  test("refuses a session open in this agent until it is closed", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const open = await peer.session();

    const refused = await peer.request("session/delete", { sessionId: open });

    expect(refused.error).toMatchObject({
      code: -32600,
      message: "Session is open in this agent; close it first.",
      data: { reason: "live", holder: { pid: peer.child.pid, self: true } },
    });
    expect(existsSync(transcriptPath(peer, open))).toBe(true);
  });

  test("answers an unknown session as invalid", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();

    const refused = await peer.request("session/delete", {
      sessionId: "00000000-0000-4000-8000-000000000009",
    });

    expect(refused.error).toMatchObject({ code: -32602 });
  });
});
