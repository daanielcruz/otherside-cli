import { afterEach, describe, expect, test } from "bun:test";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

function activityWaits(peer: ProtocolPeer, sessionId: string): Array<Frame | null> {
  return peer.frames.flatMap((frame) =>
    frame.method === "_otherside/session_activity_changed" &&
    isRecord(frame.params) &&
    frame.params.sessionId === sessionId
      ? [isRecord(frame.params.waiting) ? frame.params.waiting : null]
      : [],
  );
}

describe("ACP turn waiting", () => {
  for (const version of [1, 2]) {
    test(`v${version} advertises the waiting state`, async () => {
      const peer = new ProtocolPeer();
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/turnWaiting": true } });
    });
  }

  test("publishes a stalled reply in the activity, clears it on cancel, and records the wait", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);
    const sessionId = await peer.session();
    const startedAt = Date.now();
    await peer.prompt(sessionId, "hold");
    await peer.wait((frame) => JSON.stringify(frame).includes('"text":"Waiting"'));
    const published = await peer.wait(
      (frame) =>
        frame.method === "_otherside/session_activity_changed" &&
        isRecord(frame.params) &&
        isRecord(frame.params.waiting),
    );
    const waiting = isRecord(published.params) ? published.params.waiting : null;
    expect(waiting).toMatchObject({
      phase: "stalled",
      provider: "xai",
      model: "acp-test-model",
      received: { text: true, thinking: false, toolCall: false },
      message: expect.stringMatching(
        /^Waiting for Test model: no data for \ds\. It may be preparing a long tool call\.$/,
      ),
    });
    if (!isRecord(waiting)) throw new Error("Missing waiting state");
    expect(waiting.since).toBeGreaterThanOrEqual(startedAt);
    expect(waiting.messageAt).toBeGreaterThanOrEqual(Number(waiting.since) + 2_000);
    expect(await peer.result("_otherside/session_activity", { sessionId })).toHaveProperty(
      "waiting.phase",
      "stalled",
    );

    peer.notify("session/cancel", { sessionId });
    await peer.idle(sessionId);
    await peer.wait(() => activityWaits(peer, sessionId).at(-1) === null);
    expect(await peer.result("_otherside/session_activity", { sessionId })).not.toHaveProperty(
      "waiting",
    );
    const notices = peer
      .records(sessionId)
      .filter(
        (record) =>
          record.type === "attachment" &&
          isRecord(record.attachment) &&
          record.attachment.type === "turn_notice",
      );
    expect(notices).toMatchObject([
      {
        attachment: {
          text: expect.stringMatching(
            /^Interrupted after \ds with no data from Test model; its reply had started\.$/,
          ),
        },
      },
    ]);
  }, 20_000);

  test("keeps a reply that streams without pause out of the waiting state", async () => {
    const peer = new ProtocolPeer();
    await peer.initialize(2);
    const sessionId = await peer.session();
    await peer.prompt(sessionId, "hello");
    await peer.idle(sessionId);
    expect(activityWaits(peer, sessionId).filter((waiting) => waiting !== null)).toEqual([]);
  });
});
