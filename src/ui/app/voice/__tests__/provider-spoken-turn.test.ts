import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_PEER_PROTOCOL,
  AgentPeer,
  type AgentPeerTimers,
  FINISHED_RESULT_TEXT,
  type PeerTimerName,
  STOPPED_RESULT_TEXT,
} from "@/engine/providers/anthropic/conversation/agent-peer.ts";
import { messageField, stringField } from "@/engine/providers/antigravity/conversation/protobuf.ts";
import { AgentTunnel } from "@/engine/providers/antigravity/conversation/tunnel.ts";
import { stateUpdateResponse } from "@/engine/providers/antigravity/conversation/tunnel-wire.ts";
import type { TunnelReply } from "@/engine/providers/antigravity/conversation/wire.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { LiveFrameReader, workReplyFrame } from "@/engine/providers/codex/conversation/wire.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import type {
  CallListener,
  ConversationCall,
  ConversationProvider,
} from "@/engine/voice/conversation/contract.ts";
import { type Conversation, startConversation } from "@/engine/voice/conversation/conversation.ts";
import { voiceNextLineReminder } from "@/harness/routines/voice-conversation/index.ts";
import { clear as clearPermissions } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";
import { queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { requestBackgroundResumeRef } from "@/store/turn-run/index.ts";
import { type FirstTool, type SpokenSession, spokenSession } from "./spoken-session-fixture.ts";

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

/**
 * One provider's voice side, built from that provider's own wire pieces: how the voice hands a
 * request over, how it stops the work, and what it was told back.
 */
interface VoiceSide {
  readonly provider: ConversationProvider;
  /** Hands a request over through the provider's own call; resolves to the id it is known by. */
  handOver(text: string): string;
  /** Stops the work through the provider's own call; null when its wire carries no stop. */
  readonly stop: (() => void) | null;
  /** Whether the voice was told `text` as the outcome of `id`. */
  toldAnswer(id: string, text: string): boolean;
  /** Whether the voice was told that `id` closed with nothing to add. */
  toldNothingToAdd(id: string): boolean;
  /** Whether the voice was told that `id` was stopped. */
  toldStopped(id: string): boolean;
}

function callOf(answer: ConversationCall["answerWork"]): ConversationCall {
  return { sendAudio: () => {}, answerWork: answer, close: async () => {} };
}

/** Timers that never fire: the peer's keepalive plays no part in a request's work. */
function stillTimers(): AgentPeerTimers {
  const scheduled = new Set<PeerTimerName>();
  return {
    monotonicNow: () => 0,
    schedule: (name) => scheduled.add(name),
    cancel: (name) => scheduled.delete(name),
    has: (name) => scheduled.has(name),
  };
}

/** The Anthropic voice: `agent.task` and `agent.stop` frames of the agent peer, `agent.result` back. */
function anthropicSide(): VoiceSide {
  const written: Array<Record<string, unknown>> = [];
  let peer: AgentPeer | null = null;
  let seq = 0;
  let tasks = 0;
  const result = (id: string) =>
    written.find((frame) => frame.type === "agent.result" && frame.task_id === id);
  return {
    provider: {
      label: "Claude",
      outgoing: { encoding: "opus" },
      async open(listener: CallListener) {
        const opened = new AgentPeer({
          timers: stillTimers(),
          send: (frame) => {
            written.push(frame);
            return true;
          },
          onSignal: (signal) => listener.onSignal(signal),
          onEnded: () => {},
        });
        peer = opened;
        opened.receive({ type: "agent_peer.state", state: "waiting" });
        opened.receive({
          type: "agent.welcome",
          session_id: "session-placeholder",
          protocol: AGENT_PEER_PROTOCOL,
          liveness_s: 30,
          up_to_seq: 0,
          features: [],
        });
        return callOf((id, reply) => opened.answerWork(id, reply));
      },
    },
    handOver(text) {
      tasks += 1;
      const id = `task-${tasks}`;
      seq += 1;
      peer?.receive({ type: "agent.task", seq, task_id: id, text });
      return id;
    },
    stop() {
      seq += 1;
      peer?.receive({ type: "agent.stop", seq });
    },
    toldAnswer: (id, text) => result(id)?.outcome === "done" && result(id)?.text === text,
    toldNothingToAdd: (id) =>
      result(id)?.outcome === "done" && result(id)?.text === FINISHED_RESULT_TEXT,
    toldStopped: (id) =>
      result(id)?.outcome === "stopped" && result(id)?.text === STOPPED_RESULT_TEXT,
  };
}

const TRAJECTORY = "00000000-0000-4000-8000-00000000000a";
const STATE_CALL = 1;

/**
 * The Antigravity voice: its tunnelled "send user message" and "cancel" calls, and the session's
 * agent state it watches.
 */
function antigravitySide(): VoiceSide {
  const sent: TunnelReply[] = [];
  let tunnel: AgentTunnel | null = null;
  let callId = STATE_CALL;
  /** Every agent state the voice watched, as the bytes it received. */
  const watched = (): Buffer[] =>
    sent.flatMap((reply) =>
      reply.callId === STATE_CALL && "response" in reply ? [Buffer.from(reply.response)] : [],
    );
  const state = (update: Parameters<typeof stateUpdateResponse>[0]): boolean => {
    const expected = stateUpdateResponse(update);
    return watched().some((response) => response.equals(expected));
  };
  const reported = (text: string): boolean => watched().some((response) => response.includes(text));
  return {
    provider: {
      label: "Antigravity",
      outgoing: { encoding: "opus" },
      async open(listener: CallListener) {
        const opened = new AgentTunnel({
          trajectoryId: TRAJECTORY,
          catalog: { models: [], sorts: [], defaultModelNumber: null },
          history: () => [],
          send: (reply) => sent.push(reply),
          onWork: (id, message) =>
            listener.onSignal({ kind: "work", request: { id, text: message.text } }),
          onCancelWork: () => listener.onSignal({ kind: "cancelWork" }),
        });
        tunnel = opened;
        opened.handle({
          callId: STATE_CALL,
          start: { method: "STREAM_AGENT_STATE_UPDATES", request: Buffer.alloc(0) },
        });
        return callOf((id, reply) => opened.workReply(id, reply));
      },
    },
    handOver(text) {
      callId += 1;
      tunnel?.handle({
        callId,
        start: {
          method: "SEND_USER_CASCADE_MESSAGE",
          request: messageField(2, [stringField(1, text)]),
        },
      });
      return `voice-work-${callId}`;
    },
    stop() {
      callId += 1;
      tunnel?.handle({
        callId,
        start: { method: "CANCEL_CASCADE_INVOCATION", request: Buffer.alloc(0) },
      });
    },
    toldAnswer: (_id, text) =>
      reported(text) &&
      state({ trajectoryId: TRAJECTORY, status: "IDLE", termination: "NO_TOOL_CALL" }),
    toldNothingToAdd: () =>
      state({ trajectoryId: TRAJECTORY, status: "IDLE", termination: "NO_TOOL_CALL" }),
    toldStopped: () =>
      state({ trajectoryId: TRAJECTORY, status: "IDLE", termination: "USER_CANCELED" }),
  };
}

/** The Codex voice: its `delegation.created` hand-over, the delegation's context frames back. */
function codexSide(): VoiceSide {
  const reader = new LiveFrameReader();
  const appended: Array<{ delegation_item_id: string; channel: string; text: string }> = [];
  let listening: CallListener | null = null;
  let items = 0;
  const spoken = (id: string, text: string): boolean =>
    appended.some(
      (frame) =>
        frame.delegation_item_id === id && frame.channel === "speakable" && frame.text === text,
    );
  return {
    provider: {
      label: "Codex",
      outgoing: { encoding: "opus" },
      async open(listener: CallListener) {
        listening = listener;
        return callOf((id, reply) => {
          const frame = workReplyFrame(id, reply);
          if (frame === null) return;
          const parsed = JSON.parse(frame) as {
            delegation_item_id: string;
            channel: string;
            content: Array<{ text: string }>;
          };
          appended.push({ ...parsed, text: parsed.content[0]?.text ?? "" });
        });
      },
    },
    handOver(text) {
      items += 1;
      const id = `item_work_${items}`;
      const read = reader.read(
        JSON.stringify({
          type: "delegation.created",
          item: { id, content: [{ type: "input_text", text }] },
        }),
      );
      if (read.kind === "signal") listening?.onSignal(read.signal);
      return id;
    },
    stop: null,
    toldAnswer: (id, text) => spoken(id, `[COMPLETE] ${text}`),
    toldNothingToAdd: (id) => spoken(id, "[SILENT] nothing to add"),
    toldStopped: (id) => spoken(id, "[COMPLETE] The work was cancelled."),
  };
}

const SIDES: ReadonlyArray<{ id: ProviderId; side: () => VoiceSide }> = [
  { id: "anthropic", side: anthropicSide },
  { id: "antigravity", side: antigravitySide },
  { id: "codex", side: codexSide },
];

/** Text as it appears inside the JSON body of a model request. */
const inBody = (text: string): string => JSON.stringify(text).slice(1, -1);

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

const spokenWords = (records: readonly SessionRecord[]): string[] =>
  records.flatMap((record) =>
    record.type === "user_message" && record.fromVoice === true ? [record.content] : [],
  );

for (const { id: providerId, side: makeSide } of SIDES) {
  describe(`a spoken request on the ${providerId} voice`, () => {
    const anthropic = providers.get("anthropic");
    let root = "";
    let savedConfigDir: string | undefined;
    let conversation: Conversation | null = null;

    beforeEach(() => {
      requestBackgroundResumeRef.current = () => {};
      root = mkdtempSync(join(tmpdir(), `voice-${providerId}-`));
      savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
      process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
      sessionTitleActions.setAttempted(true);
    });

    afterEach(async () => {
      await conversation?.stop();
      conversation = null;
      queueActions.clear();
      clearPermissions();
      providers.register(anthropic);
      sessionTitleActions.setAttempted(false);
      if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
      resetShellSnapshotForTests();
      removeScratch(root);
    });

    /** A live call on the provider's voice side, its work run by the session's delegate. */
    async function call(
      tool?: FirstTool,
      stop?: (session: SpokenSession) => () => void,
    ): Promise<{ session: SpokenSession; side: VoiceSide }> {
      const session = spokenSession(root, tool);
      const side = makeSide();
      const live = startConversation({
        component: new FakeAudioComponent(),
        provider: side.provider,
        delegate: stop ? session.delegateWith({ stop: stop(session) }) : session.delegate,
        onEvent: () => {},
      });
      conversation = live;
      await until(() => live.state() === "listening", "the call going live");
      return { session, side };
    }

    it("runs as the session's own turn, its words right after the voice reminder and no coordinator note, and the voice is told the answer", async () => {
      const { session, side } = await call();
      const words = "Create a folder named notes on the Desktop.";
      const id = side.handOver(words);
      await until(() => side.toldAnswer(id, "placeholder answer 1"), "the answer on the voice");

      expect(session.requests).toHaveLength(1);
      const body = session.requests[0] ?? "";
      const reminderAt = body.indexOf(inBody(voiceNextLineReminder()));
      expect(reminderAt).toBeGreaterThanOrEqual(0);
      expect(reminderAt).toBeLessThan(body.indexOf(inBody(words)));
      expect(body).not.toContain("The request above came by voice.");
      expect(body).not.toContain("start one helper with `Agent`");
      expect(spokenWords(session.session.records)).toEqual([words]);
    });

    it("delivers the result even when the microphone is muted during the turn", async () => {
      const { session, side } = await call();
      session.holdNextReply();
      const id = side.handOver("Count the files.");
      await until(() => session.guard.active && session.requests.length === 1, "the running turn");
      conversation?.setMuted(true);
      expect(conversation?.microphoneOpen()).toBe(false);
      session.release();
      await until(() => side.toldAnswer(id, "placeholder answer 1"), "the answer on the voice");
      expect(conversation?.muted()).toBe(true);
      expect(session.requests).toHaveLength(1);
    });

    it("waits for the next gap of a running turn, joins it there, and the voice is told the turn's answer", async () => {
      writeFileSync(join(root, "notes.txt"), "placeholder notes\n");
      const { session, side } = await call({
        name: "Read",
        input: { file_path: join(root, "notes.txt") },
      });
      session.holdNextReply();
      const first = side.handOver("Read the notes.");
      await until(() => session.guard.active && session.requests.length === 1, "the first turn");
      const second = side.handOver("Also count the lines.");
      await Bun.sleep(100);
      expect(session.requests).toHaveLength(1);
      expect(spokenWords(session.session.records)).toEqual(["Read the notes."]);

      session.release();
      await until(
        () => side.toldAnswer(first, "placeholder answer 2"),
        "the turn's answer on the voice",
      );
      await until(() => side.toldNothingToAdd(second), "the joined request closing");
      expect(session.requests).toHaveLength(2);
      expect(session.requests[0]).not.toContain("Also count the lines.");
      expect(session.requests[1]).toContain("Also count the lines.");
      const records = session.session.records;
      const joinedAt = records.findIndex(
        (record) => record.type === "user_message" && record.content === "Also count the lines.",
      );
      expect(records.slice(0, joinedAt).some((record) => record.type === "tool_result")).toBe(true);
    });

    // Codex's wire carries no stop: a spoken "stop" reaches the session as a request of its own,
    // at the next gap, as the test above hands one over.
    if (makeSide().stop === null) return;

    it("stops the running turn when the voice cancels it, and the voice is told it stopped", async () => {
      let stops = 0;
      const { session, side } = await call(undefined, (held) => () => {
        stops += 1;
        held.guard.abort();
        held.release();
      });
      session.holdNextReply();
      const id = side.handOver("Count the files.");
      await until(() => session.guard.active && session.requests.length === 1, "the turn");
      side.stop?.();
      await until(() => side.toldStopped(id), "the stop on the voice");
      expect(stops).toBe(1);
    });
  });
}
