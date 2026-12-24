import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const HOUR_MS = 3_600_000;
const ONE_REPLY = { input: 12, cacheRead: 2, cacheWrite: 0, output: 3, reasoning: 0 };

async function historyRows(peer: ProtocolPeer): Promise<Frame[]> {
  const hour = Math.floor(Date.now() / HOUR_MS) * HOUR_MS;
  const history = await peer.result("_otherside/usage_history", {
    since: new Date(hour - HOUR_MS).toISOString(),
    until: new Date(hour + 2 * HOUR_MS).toISOString(),
  });
  if (!Array.isArray(history.rows)) throw new Error("Missing history rows");
  return history.rows.filter(isRecord);
}

async function finishedTurn(peer: ProtocolPeer, sessionId: string): Promise<void> {
  const start = peer.frames.length;
  expect((await peer.prompt(sessionId, "hello")).error).toBeUndefined();
  await peer.wait(
    (frame) =>
      peer.frames.indexOf(frame) >= start &&
      isRecord(frame.params) &&
      frame.params.sessionId === sessionId &&
      isRecord(frame.params.update) &&
      frame.params.update.sessionUpdate === "state_update" &&
      frame.params.update.state === "idle",
  );
}

function spendBySession(rows: Frame[]): Record<string, { requests: unknown; tokens: unknown }> {
  return Object.fromEntries(
    rows.map((row) => [String(row.sessionId), { requests: row.requests, tokens: row.tokens }]),
  );
}

describe("a forked conversation", () => {
  test("counts each response once in the usage history", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);
    const sessionId = await peer.session();
    await finishedTurn(peer, sessionId);

    const fork = await peer.result("session/fork", { sessionId, cwd: peer.cwd, mcpServers: [] });
    if (typeof fork.sessionId !== "string") throw new Error("Missing fork id");
    expect(
      peer.records(fork.sessionId).filter((record) => record.type === "assistant_message"),
    ).toEqual([expect.objectContaining({ carried: true, usage: expect.any(Object) })]);

    expect(spendBySession(await historyRows(peer))).toEqual({
      [sessionId]: { requests: 1, tokens: ONE_REPLY },
    });

    await finishedTurn(peer, fork.sessionId);
    expect(spendBySession(await historyRows(peer))).toEqual({
      [sessionId]: { requests: 1, tokens: ONE_REPLY },
      [fork.sessionId]: { requests: 1, tokens: ONE_REPLY },
    });
  });
});
