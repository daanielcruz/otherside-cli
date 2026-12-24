import { afterEach, describe, expect, test } from "bun:test";
import { closeProtocolPeers, ProtocolPeer } from "./protocol-peer.ts";

const holders: ProtocolPeer[] = [];

afterEach(async () => {
  for (const holder of holders.splice(0)) await holder.close(true);
  await closeProtocolPeers();
});

/** Two agents on one store: `holder` opens a session the other then asks for. */
async function heldSession(): Promise<{ peer: ProtocolPeer; holder: ProtocolPeer; id: string }> {
  const peer = new ProtocolPeer();
  const holder = new ProtocolPeer({}, {}, peer.root);
  holders.push(holder);
  await holder.initialize();
  await peer.initialize();
  return { peer, holder, id: await holder.session() };
}

describe("ACP session claim", () => {
  test.each([
    "session/load",
    "session/resume",
  ])("refuses %s of a session another process holds and names the holder", async (method) => {
    const { peer, holder, id } = await heldSession();

    const refused = await peer.request(method, { sessionId: id, cwd: peer.cwd, mcpServers: [] });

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
  });

  test("opens the session once its holder has closed it", async () => {
    const { peer, holder, id } = await heldSession();
    await holder.result("session/close", { sessionId: id });

    await peer.result("session/load", { sessionId: id, cwd: peer.cwd, mcpServers: [] });

    const listed = await peer.result("session/list", { cwd: peer.cwd });
    expect(listed.sessions).toMatchObject([
      {
        sessionId: id,
        _meta: { "otherside/session": { live: { pid: peer.child.pid, self: true } } },
      },
    ]);
  });

  test("opens the session when its holder ended without letting it go", async () => {
    const { peer, holder, id } = await heldSession();
    holder.child.kill("SIGKILL");
    await holder.child.exited;

    await peer.result("session/resume", { sessionId: id, cwd: peer.cwd, mcpServers: [] });
  });

  test("continues a held session in a copy", async () => {
    const { peer, id } = await heldSession();

    const forked = await peer.result("session/fork", {
      sessionId: id,
      cwd: peer.cwd,
      mcpServers: [],
    });

    expect(forked.sessionId).not.toBe(id);
  });
});
