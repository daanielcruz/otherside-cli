import { afterEach, describe, expect, test } from "bun:test";
import { deriveChipUsage } from "@/engine/session/usage/chip-derive.ts";
import { emptyTokenTotals } from "@/engine/session/usage/provider.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { CONTEXT_REQUEST, FULL_REQUEST, SMALL_WINDOW } from "./context-fixture.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

afterEach(closeProtocolPeers);

const WINDOW = 200_000;
/** Each test drives an agent child through whole turns, a compaction among them. */
const TURN_TIMEOUT_MS = 20_000;

/** What the terminal's context chip shows after one main-thread request reported `usage`. */
function chipReading(usage: typeof CONTEXT_REQUEST): number {
  return deriveChipUsage({
    mainLastContext: usage,
    messages: [],
    mainTokenTotals: emptyTokenTotals(),
    provider: "xai",
    model: "acp-test-model",
    contextWarningSuppressed: false,
    fallbackContextTokens: 0,
    queuedText: "",
    autoCompactRemainingPct: () => undefined,
  }).activeContextTotal;
}

/** The context readings sent for a session from frame `from` on. */
function readings(peer: ProtocolPeer, sessionId: string, from = 0): Frame[] {
  return peer.frames
    .slice(from)
    .flatMap((frame) =>
      frame.method === "session/update" &&
      isRecord(frame.params) &&
      frame.params.sessionId === sessionId &&
      isRecord(frame.params.update) &&
      frame.params.update.sessionUpdate === "usage_update"
        ? [frame.params.update]
        : [],
    );
}

async function reading(peer: ProtocolPeer, sessionId: string, from: number): Promise<Frame> {
  await peer.wait(() => readings(peer, sessionId, from).length > 0);
  const [first] = readings(peer, sessionId, from);
  if (!first) throw new Error("Missing context reading");
  return first;
}

async function turn(peer: ProtocolPeer, sessionId: string, text: string): Promise<Frame[]> {
  const from = peer.frames.length;
  expect((await peer.prompt(sessionId, text)).error).toBeUndefined();
  await peer.wait(
    (frame) =>
      peer.frames.indexOf(frame) >= from &&
      frame.method === "session/update" &&
      isRecord(frame.params) &&
      frame.params.sessionId === sessionId &&
      isRecord(frame.params.update) &&
      frame.params.update.state === "idle",
  );
  return readings(peer, sessionId, from);
}

describe("the context reading over ACP", () => {
  test(
    "a turn sends the reading the terminal chip shows",
    async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(2);
      const sessionId = await peer.session();

      const sent = await turn(peer, sessionId, "context-turn");

      expect(sent.at(-1)).toEqual({
        sessionUpdate: "usage_update",
        used: chipReading(CONTEXT_REQUEST),
        size: WINDOW,
      });
    },
    TURN_TIMEOUT_MS,
  );

  test(
    "an opened session sends its reading once",
    async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(2);
      const sessionId = await peer.session();

      const opened = await reading(peer, sessionId, 0);

      expect(opened).toEqual({
        sessionUpdate: "usage_update",
        used: expect.any(Number),
        size: WINDOW,
      });
      expect(Number(opened.used)).toBeGreaterThan(0);
      expect(readings(peer, sessionId)).toHaveLength(1);
    },
    TURN_TIMEOUT_MS,
  );

  test(
    "a loaded or resumed session sends the reading its transcript stamped",
    async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(2);
      const sessionId = await peer.session();
      await turn(peer, sessionId, "context-turn");
      const expected = {
        sessionUpdate: "usage_update",
        used: chipReading(CONTEXT_REQUEST),
        size: WINDOW,
      };

      for (const method of ["session/load", "session/resume"]) {
        await peer.result("session/close", { sessionId });
        const from = peer.frames.length;
        await peer.result(method, { sessionId, cwd: peer.cwd, mcpServers: [] });
        expect(await reading(peer, sessionId, from)).toEqual(expected);
      }
    },
    TURN_TIMEOUT_MS,
  );

  test(
    "compaction sends the lower reading",
    async () => {
      const peer = new ProtocolPeer();
      await peer.initialize(2);
      const sessionId = await peer.session();
      await turn(peer, sessionId, "context-turn");

      const [full, compacted, ...rest] = await turn(peer, sessionId, "context-full");

      expect(peer.records(sessionId).some((record) => record.type === "compaction_mark")).toBe(
        true,
      );
      expect(full?.used).toBe(chipReading(FULL_REQUEST));
      expect(Number(compacted?.used)).toBeGreaterThan(0);
      expect(Number(compacted?.used)).toBeLessThan(chipReading(FULL_REQUEST));
      expect(rest).toEqual([]);
      const next = await turn(peer, sessionId, "context-turn");
      expect(next.map((update) => update.used)).toEqual([chipReading(CONTEXT_REQUEST)]);
    },
    TURN_TIMEOUT_MS,
  );

  test(
    "a delegated agent's usage leaves the reading alone",
    async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_DISABLE_AGENT_AUTO_BACKGROUND: "1" });
      await peer.initialize(2);
      const sessionId = await peer.session();
      await peer.result("session/set_mode", { sessionId, modeId: "yolo" });

      const sent = await turn(peer, sessionId, "context-agent");

      expect(
        peer
          .updates()
          .some(
            (update) =>
              update.sessionUpdate === "tool_call_update" &&
              update.status === "completed" &&
              JSON.stringify(update.rawOutput).includes("Worker finished"),
          ),
      ).toBe(true);
      expect(sent.map((update) => update.used)).toEqual([chipReading(CONTEXT_REQUEST)]);
    },
    TURN_TIMEOUT_MS,
  );

  test(
    "a model with another window sends the new size",
    async () => {
      const peer = new ProtocolPeer({}, { OTHERSIDE_ACP_CONTEXT_FIXTURE: "1" });
      await peer.initialize(2);
      const sessionId = await peer.session();
      await turn(peer, sessionId, "context-turn");
      const from = peer.frames.length;

      await peer.result("session/set_model", { sessionId, modelId: "xai/acp-test-small" });

      expect(await reading(peer, sessionId, from)).toEqual({
        sessionUpdate: "usage_update",
        used: chipReading(CONTEXT_REQUEST),
        size: SMALL_WINDOW,
      });
    },
    TURN_TIMEOUT_MS,
  );
});
