import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";
import { FIXTURE_QUOTA_RESET_EPOCH_MS } from "./quota-fixture.ts";

afterEach(closeProtocolPeers);

const REFUSAL = "This request was declined by the provider.";

/** The text of every message chunk the agent sent, in order. */
function messages(peer: ProtocolPeer): string[] {
  return peer
    .updates()
    .flatMap((update) =>
      update.sessionUpdate === "agent_message_chunk" &&
      isRecord(update.content) &&
      typeof update.content.text === "string"
        ? [update.content.text]
        : [],
    );
}

async function stoppedPeer(version: number): Promise<{ peer: ProtocolPeer; sessionId: string }> {
  const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_QUOTA_FIXTURE: "1" });
  await peer.initialize(version);
  return { peer, sessionId: await peer.session() };
}

/** The prompt's stop: the v1 reply, or the v2 idle state that carries the result. */
async function stop(peer: ProtocolPeer, version: number, sessionId: string, text: string) {
  const reply = await peer.prompt(sessionId, text);
  if (version === 1) return { result: reply.result, error: reply.error };
  const idle = await peer.idle(sessionId);
  return { result: idle, error: idle.error };
}

function messageOf(error: unknown): string {
  if (!isRecord(error) || typeof error.message !== "string")
    throw new Error(`Expected a stop error: ${JSON.stringify(error)}`);
  return error.message;
}

describe("ACP turn stop", () => {
  for (const version of [1, 2]) {
    test(`v${version} says why a failed provider request stopped only in the stop`, async () => {
      const { peer, sessionId } = await stoppedPeer(version);
      const stopped = await stop(peer, version, sessionId, "fail");
      expect(messageOf(stopped.error)).toContain("Deterministic provider failure");
      expect(messages(peer).join("")).not.toContain("Deterministic provider failure");
    });

    test(`v${version} says why a quota stop stopped only in the stop, with its reset`, async () => {
      const { peer, sessionId } = await stoppedPeer(version);
      const stopped = await stop(peer, version, sessionId, "quota-reset");
      expect(stopped.error).toMatchObject({
        code: -32004,
        data: { resetsAt: new Date(FIXTURE_QUOTA_RESET_EPOCH_MS).toISOString() },
      });
      expect(messages(peer).join("")).not.toContain("quota");
    });
  }

  test("v2 ends a refusal on its stop reason and says why only in the stop", async () => {
    const { peer, sessionId } = await stoppedPeer(2);
    const stopped = await stop(peer, 2, sessionId, "refuse");
    expect(stopped.result).toMatchObject({ stopReason: "refusal", error: { message: REFUSAL } });
    expect(messages(peer)).not.toContain(REFUSAL);
  });

  test("v1 ends a refusal on its stop reason and says why once in a message", async () => {
    const { peer, sessionId } = await stoppedPeer(1);
    const stopped = await stop(peer, 1, sessionId, "refuse");
    expect(stopped.error).toBeUndefined();
    expect(stopped.result).toMatchObject({ stopReason: "refusal" });
    expect(messages(peer).filter((text) => text === REFUSAL)).toHaveLength(1);
  });

  for (const version of [1, 2]) {
    test(`v${version} says what a cancelled turn was waiting for only in the stop`, async () => {
      const { peer, sessionId } = await stoppedPeer(version);
      const reply =
        version === 1
          ? peer.prompt(sessionId, "hold")
          : peer.prompt(sessionId, "hold").then(() => peer.idle(sessionId));
      await peer.wait(
        (frame) =>
          frame.method === "_otherside/session_activity_changed" &&
          isRecord(frame.params) &&
          isRecord(frame.params.waiting),
      );
      peer.notify("session/cancel", { sessionId });
      const settled: Frame = await reply;
      const result = version === 1 ? settled.result : settled;
      expect(result).toMatchObject({
        stopReason: "cancelled",
        _meta: {
          "otherside/interruptedWait": expect.stringMatching(
            /^Interrupted after \ds with no data from Test model; its reply had started\.$/,
          ),
        },
      });
      expect(messages(peer).join("")).not.toContain("Interrupted");
    }, 20_000);
  }
});
