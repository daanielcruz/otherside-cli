import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";
import { FIXTURE_QUOTA_RESET_EPOCH_MS } from "./quota-fixture.ts";

afterEach(closeProtocolPeers);

const QUOTA_FIXTURE = { OTHERSIDE_ACP_QUOTA_FIXTURE: "1" };

async function quotaPeer(version: number): Promise<{ peer: ProtocolPeer; sessionId: string }> {
  const peer = new ProtocolPeer({}, QUOTA_FIXTURE);
  await peer.initialize(version);
  return { peer, sessionId: await peer.session() };
}

/** The prompt's outcome: the v1 reply, or the v2 idle state that carries the result. */
async function outcome(peer: ProtocolPeer, version: number, sessionId: string, text: string) {
  const reply = await peer.prompt(sessionId, text);
  if (version === 1) return reply;
  expect(reply.error).toBeUndefined();
  const idle = await peer.idle(sessionId);
  return { result: idle, error: idle.error };
}

function errorOf(frame: Frame): Frame {
  if (!isRecord(frame.error)) throw new Error(`Expected an error: ${JSON.stringify(frame)}`);
  return frame.error;
}

describe("ACP quota stop", () => {
  for (const version of [1, 2]) {
    test(`v${version} advertises the quota stop`, async () => {
      const peer = new ProtocolPeer();
      const result = await peer.initialize(version);
      const capabilities = version === 2 ? result.capabilities : result.agentCapabilities;
      expect(isRecord(capabilities) && capabilities._meta).toMatchObject({
        "otherside/quotaStop": true,
      });
    });

    test(`v${version} fails a prompt stopped by exhausted quota with the reset the provider gave`, async () => {
      const { peer, sessionId } = await quotaPeer(version);
      const error = errorOf(await outcome(peer, version, sessionId, "quota-reset"));
      expect(error.code).toBe(-32004);
      expect(error.data).toEqual({
        reason: "quota",
        provider: "xai",
        resetsAt: new Date(FIXTURE_QUOTA_RESET_EPOCH_MS).toISOString(),
      });
      expect(typeof error.message).toBe("string");
    });

    test(`v${version} omits the reset instant when the provider gave none`, async () => {
      const { peer, sessionId } = await quotaPeer(version);
      const error = errorOf(await outcome(peer, version, sessionId, "quota"));
      expect(error.code).toBe(-32004);
      expect(error.data).toEqual({ reason: "quota", provider: "xai" });
    });

    test(`v${version} keeps a quota stop out of the user's interruptions`, async () => {
      const { peer, sessionId } = await quotaPeer(version);
      await outcome(peer, version, sessionId, "quota");
      const records = JSON.stringify(peer.records(sessionId));
      expect(records).not.toContain("interrupted");
      expect(records).toContain('"type":"api_error"');
    });

    test(`v${version} answers a prompt whose rate limit was retried`, async () => {
      const { peer, sessionId } = await quotaPeer(version);
      const frame = await outcome(peer, version, sessionId, "throttle");
      expect(frame.error).toBeUndefined();
      expect(isRecord(frame.result) && frame.result.stopReason).toBe("end_turn");
      expect(peer.updates().some((update) => update.sessionUpdate === "agent_message_chunk")).toBe(
        true,
      );
    });

    test(`v${version} fails a rate-limited request as a plain failure, not a quota stop`, async () => {
      const { peer, sessionId } = await quotaPeer(version);
      const error = errorOf(await outcome(peer, version, sessionId, "throttle-spent"));
      expect(error.code).toBe(-32603);
      expect(error.data).toBeUndefined();
    });
  }
});
