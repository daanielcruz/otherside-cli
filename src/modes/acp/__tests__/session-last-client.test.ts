import { afterEach, describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const repo = resolve(import.meta.dir, "../../../..");
const desktop = { client: "acp", clientName: "test-client" };

async function lastClientOf(peer: ProtocolPeer, sessionId: string): Promise<unknown> {
  const listed = await peer.result("session/list", { cwd: peer.cwd });
  const entry = Array.isArray(listed.sessions)
    ? listed.sessions.find((session: Frame) => isRecord(session) && session.sessionId === sessionId)
    : undefined;
  if (!isRecord(entry) || !isRecord(entry._meta)) throw new Error("Missing listed session");
  const details = entry._meta["otherside/session"];
  if (!isRecord(details)) throw new Error("Missing session details");
  return details.lastClient;
}

async function turn(peer: ProtocolPeer, sessionId: string): Promise<void> {
  const since = peer.frames.length;
  await peer.prompt(sessionId, "hello");
  await peer.idle(sessionId, since);
}

/** A print-mode run of the terminal resuming `sessionId` in the peer's store. */
function printTurn(peer: ProtocolPeer, sessionId: string): void {
  const run = Bun.spawnSync(
    [
      process.execPath,
      "--preload",
      join(import.meta.dir, "provider-fixture.ts"),
      join(repo, "src/main.ts"),
      "-p",
      "hello",
      "--resume",
      sessionId,
    ],
    {
      cwd: peer.cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        HOME: peer.root,
        OTHERSIDE_CONFIG_DIR: join(peer.root, "config"),
        OTHERSIDE_EPHEMERAL_SESSIONS_DIR: join(peer.root, "sessions"),
        OTHERSIDE_DISABLE_CRON: "1",
        NODE_ENV: "test",
      },
    },
  );
  if (run.exitCode !== 0) throw new Error(run.stderr.toString());
}

describe("ACP session list last client", () => {
  test("is null for a session no client has written a turn into", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();

    expect(await lastClientOf(peer, sessionId)).toBeNull();
  });

  test("names the agent's client once it writes a turn", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();

    await turn(peer, sessionId);

    expect(await lastClientOf(peer, sessionId)).toEqual(desktop);
  });

  test("follows the session to the terminal and back, and survives a close", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const sessionId = await peer.session();
    await turn(peer, sessionId);
    await peer.result("session/close", { sessionId });

    printTurn(peer, sessionId);
    expect(await lastClientOf(peer, sessionId)).toEqual({ client: "terminal", clientName: null });

    await peer.result("session/resume", { sessionId, cwd: peer.cwd, mcpServers: [] });
    expect(await lastClientOf(peer, sessionId)).toEqual({ client: "terminal", clientName: null });
    await turn(peer, sessionId);
    expect(await lastClientOf(peer, sessionId)).toEqual(desktop);
  });

  test("starts a copy without one, until the copier writes a turn", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize();
    const source = await peer.session();
    await turn(peer, source);
    await peer.result("session/close", { sessionId: source });

    const forked = await peer.result("session/fork", {
      sessionId: source,
      cwd: peer.cwd,
      mcpServers: [],
    });
    if (typeof forked.sessionId !== "string") throw new Error("Missing fork id");
    expect(await lastClientOf(peer, forked.sessionId)).toBeNull();

    await turn(peer, forked.sessionId);
    expect(await lastClientOf(peer, forked.sessionId)).toEqual(desktop);
  });
});
