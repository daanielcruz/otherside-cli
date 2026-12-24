import { describe, expect, it } from "bun:test";
import type { CallSignal } from "@/engine/voice/conversation/contract.ts";
import {
  ACK_DELAY_MS,
  ACTIVITY_REPEAT_WINDOW_MS,
  AGENT_PEER_FEATURES,
  AGENT_PEER_NAME,
  AGENT_PEER_PROTOCOL,
  AgentPeer,
  type AgentPeerEndReason,
  type AgentPeerTimers,
  FINISHED_RESULT_TEXT,
  type HistoryEntry,
  LIVENESS_GRACE_MS,
  OPENING_AGENT_NOTE,
  OTHERS_WORK_NOTICE,
  type PeerTimerName,
  PING_TIMEOUT_MS,
  STOPPED_RESULT_TEXT,
} from "../agent-peer.ts";

class FakePeerTimers implements AgentPeerTimers {
  now = 0;
  wall = 1_700_000_000_000;
  private readonly scheduled = new Map<PeerTimerName, { at: number; run: () => void }>();

  wallNow(): number {
    return this.wall;
  }

  monotonicNow(): number {
    return this.now;
  }

  schedule(name: PeerTimerName, delayMs: number, run: () => void): void {
    this.scheduled.set(name, { at: this.now + delayMs, run });
  }

  cancel(name: PeerTimerName): void {
    this.scheduled.delete(name);
  }

  has(name: PeerTimerName): boolean {
    return this.scheduled.has(name);
  }

  advance(ms: number): void {
    const target = this.now + ms;
    while (true) {
      let nextName: PeerTimerName | null = null;
      let nextAt = Infinity;
      for (const [name, entry] of this.scheduled) {
        if (entry.at <= target && entry.at < nextAt) {
          nextAt = entry.at;
          nextName = name;
        }
      }
      if (nextName === null) break;
      const entry = this.scheduled.get(nextName);
      this.scheduled.delete(nextName);
      const delta = nextAt - this.now;
      this.now = nextAt;
      this.wall += delta;
      entry?.run();
    }
    const remaining = target - this.now;
    this.now = target;
    this.wall += remaining;
  }
}

interface Harness {
  peer: AgentPeer;
  timers: FakePeerTimers;
  sent: Array<Record<string, unknown>>;
  signals: CallSignal[];
  ended: AgentPeerEndReason[];
  readyCount: () => number;
}

function createHarness(
  options: {
    history?: () => ReadonlyArray<HistoryEntry>;
    onSignal?: (signal: CallSignal, peer: AgentPeer) => void;
  } = {},
): Harness {
  const timers = new FakePeerTimers();
  const sent: Array<Record<string, unknown>> = [];
  const signals: CallSignal[] = [];
  const ended: AgentPeerEndReason[] = [];
  let ready = 0;
  const peer = new AgentPeer({
    timers,
    send: (data) => {
      sent.push(data);
      return true;
    },
    onSignal: (signal) => {
      signals.push(signal);
      options.onSignal?.(signal, peer);
    },
    onReady: () => {
      ready += 1;
    },
    onEnded: (reason) => ended.push(reason),
    history: options.history,
  });
  return { peer, timers, sent, signals, ended, readyCount: () => ready };
}

function handshake(
  harness: Harness,
  features: readonly string[] = [
    "news",
    "written",
    "written_earlier",
    "written_talk",
    "written_earlier_more",
    "activity",
    "halt",
  ],
  livenessSeconds = 30,
): void {
  harness.peer.receive({ type: "agent_peer.state", state: "waiting" });
  harness.peer.receive({
    type: "agent.welcome",
    session_id: "sess-placeholder",
    protocol: AGENT_PEER_PROTOCOL,
    liveness_s: livenessSeconds,
    up_to_seq: 0,
    features: [...features],
  });
}

describe("AgentPeer handshake, sequencing and keepalive", () => {
  it("handshakes on first agent_peer.state, advertises implemented features without quick_ask, and sends the opening silent note", () => {
    const harness = createHarness();
    harness.peer.receive({ type: "agent_peer.state", state: "waiting" });

    expect(harness.sent).toEqual([
      {
        type: "agent.hello",
        protocol: AGENT_PEER_PROTOCOL,
        name: AGENT_PEER_NAME,
        features: [...AGENT_PEER_FEATURES],
        up_to_seq: 0,
      },
    ]);
    expect(AGENT_PEER_FEATURES).not.toContain("quick_ask");
    expect(harness.readyCount()).toBe(0);

    harness.peer.receive({
      type: "agent.welcome",
      session_id: "sess-placeholder",
      protocol: AGENT_PEER_PROTOCOL,
      liveness_s: 30,
      up_to_seq: 0,
      features: ["news", "written", "halt"],
    });

    expect(harness.readyCount()).toBe(1);
    expect(harness.sent[1]).toEqual({
      type: "agent.message",
      seq: 1,
      text: OPENING_AGENT_NOTE,
      delivery: "silent",
    });
  });

  it("acknowledges sequenced server frames after 100 ms and sends keepalive acks at half the liveness interval", () => {
    const harness = createHarness();
    handshake(harness, ["halt"], 30);
    harness.sent.length = 0;

    harness.timers.advance(14_999);
    expect(harness.sent).toEqual([]);
    harness.timers.advance(1);
    expect(harness.sent).toEqual([{ type: "agent.ack", up_to_seq: 0 }]);

    harness.sent.length = 0;
    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "Check tests" });
    expect(harness.sent).toEqual([{ type: "agent.accepted", seq: 2, task_id: "t1" }]);

    harness.timers.advance(ACK_DELAY_MS - 1);
    expect(harness.sent).toHaveLength(1);
    harness.timers.advance(1);
    expect(harness.sent[1]).toEqual({ type: "agent.ack", up_to_seq: 1 });
  });

  it("ends the channel when a server seq skips ahead", () => {
    const harness = createHarness();
    handshake(harness);
    harness.peer.receive({ type: "agent.task", seq: 2, task_id: "t1", text: "Skipped seq" });
    expect(harness.ended).toEqual(["no_agent"]);
    expect(harness.peer.state).toBe("closed");
  });

  it("closes the channel on agent.session ended", () => {
    const harness = createHarness();
    handshake(harness);
    harness.peer.receive({ type: "agent.session", state: "ended", reason: "session_end" });
    expect(harness.peer.state).toBe("closed");
    expect(harness.ended).toEqual([]);
  });

  it("sends agent.ping after a write gap past liveness plus grace and ends lost if unanswered", () => {
    const harness = createHarness();
    handshake(harness, ["halt"], 30);
    harness.sent.length = 0;

    // Simulate a wall-clock jump (sleep/stall) beyond 30s + 5s before the keepalive fires.
    harness.timers.wall += 30_000 + LIVENESS_GRACE_MS + 1;
    harness.timers.advance(15_000);

    expect(harness.sent).toEqual([{ type: "agent.ping", seq: 2 }]);
    expect(harness.ended).toEqual([]);

    // Stale ack for seq 1 does not clear the pending ping for seq 2.
    harness.peer.receive({ type: "agent.ack", up_to_seq: 1 });
    harness.timers.advance(PING_TIMEOUT_MS - 1);
    expect(harness.ended).toEqual([]);
    expect(harness.peer.state).toBe("up");

    harness.timers.advance(1);
    expect(harness.ended).toEqual(["lost"]);
    expect(harness.peer.state).toBe("closed");
  });

  it("queues incoming frames while agent.ping is in flight and replays them on ack", () => {
    const harness = createHarness();
    handshake(harness, ["halt"], 30);
    harness.sent.length = 0;

    harness.timers.wall += 30_000 + LIVENESS_GRACE_MS + 1;
    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "Queued task" });
    harness.peer.receive({ type: "agent.halt", seq: 2 });

    // Only one ping sent; neither frame processed yet.
    expect(harness.sent).toEqual([{ type: "agent.ping", seq: 2 }]);
    expect(harness.signals).toEqual([]);

    // Ack covering the ping replays both queued frames; halt reports not_stopped after waiting.
    harness.peer.receive({ type: "agent.ack", up_to_seq: 2 });
    expect(harness.signals).toEqual([{ kind: "work", request: { id: "t1", text: "Queued task" } }]);
    expect(harness.sent).toEqual([
      { type: "agent.ping", seq: 2 },
      { type: "agent.accepted", seq: 3, task_id: "t1" },
      { type: "agent.halted", seq: 4, ref_seq: 2, outcome: "not_stopped" },
    ]);

    // Ping timeout was cancelled by the ack.
    harness.timers.advance(PING_TIMEOUT_MS);
    expect(harness.ended).toEqual([]);
    expect(harness.peer.state).toBe("up");
  });
});

describe("AgentPeer tasks, replies, stop and halt", () => {
  it("hands over the ids of the spoken lines a task was made from", () => {
    const harness = createHarness();
    handshake(harness);
    harness.signals.length = 0;
    harness.peer.receive({
      type: "agent.task",
      seq: 1,
      task_id: "t1",
      text: "Create the notes file",
      message_uuids: ["line-a", 7, "", "line-b"],
    });
    expect(harness.signals).toEqual([
      {
        kind: "work",
        request: { id: "t1", text: "Create the notes file", fromLines: ["line-a", "line-b"] },
      },
    ]);
  });

  it("handles agent.task, tool steps without a frame, progress, final and silent replies", () => {
    const harness = createHarness();
    handshake(harness);
    harness.sent.length = 0;

    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "Run the build" });
    expect(harness.signals).toEqual([
      { kind: "work", request: { id: "t1", text: "Run the build" } },
    ]);

    harness.peer.answerWork("t1", { kind: "step", step: { kind: "composing" } });
    harness.peer.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "c1", name: "Bash", input: {}, title: "Bash", done: false },
    });
    harness.peer.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "c1", name: "Bash", input: {}, title: "Bash", done: true },
    });
    harness.peer.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "c2", name: "Write", input: {}, title: "Write", done: false },
    });
    harness.peer.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "c3", name: "Edit", input: {}, title: "Edit", done: false },
    });
    harness.peer.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "c4", name: "Agent", input: {}, title: "Agent", done: false },
    });
    harness.peer.answerWork("t1", {
      kind: "step",
      step: { kind: "tool", id: "c5", name: "Read", input: {}, title: "Read", done: false },
    });
    harness.peer.answerWork("t1", { kind: "progress", text: "Waiting on approval." });
    harness.peer.answerWork("t1", { kind: "final", text: "All checks passed." });

    expect(harness.sent).toEqual([
      { type: "agent.accepted", seq: 2, task_id: "t1" },
      {
        type: "agent.message",
        seq: 3,
        task_id: "t1",
        text: "Waiting on approval.",
        delivery: "fyi",
        priority: "next",
      },
      {
        type: "agent.result",
        seq: 4,
        task_id: "t1",
        outcome: "done",
        text: "All checks passed.",
        used_tools: true,
      },
    ]);

    harness.sent.length = 0;
    harness.peer.receive({ type: "agent.task", seq: 2, task_id: "t2", text: "Check something" });
    harness.peer.answerWork("t2", { kind: "silent", reason: "nothing to add" });
    expect(harness.sent).toEqual([
      { type: "agent.accepted", seq: 5, task_id: "t2" },
      { type: "agent.result", seq: 6, task_id: "t2", outcome: "done", text: FINISHED_RESULT_TEXT },
    ]);

    harness.sent.length = 0;
    harness.peer.receive({ type: "agent.task", seq: 3, task_id: "t3", text: "Long and failed" });
    const longText = "a".repeat(6_050);
    harness.peer.answerWork("t3", { kind: "final", text: longText, failed: true });
    expect(harness.sent[1]).toEqual({
      type: "agent.result",
      seq: 8,
      task_id: "t3",
      outcome: "failed",
      text: "a".repeat(6_000),
    });

    harness.sent.length = 0;
    harness.peer.receive({ type: "agent.task", seq: 4, task_id: "t4", text: "Punctuation only" });
    harness.peer.answerWork("t4", { kind: "final", text: "...   !!!" });
    expect(harness.sent[1]).toEqual({
      type: "agent.result",
      seq: 10,
      task_id: "t4",
      outcome: "done",
      text: FINISHED_RESULT_TEXT,
    });
  });

  it("writes nothing for the tool calls of a task and its result once", () => {
    const harness = createHarness();
    handshake(harness);
    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "Run the build" });
    harness.sent.length = 0;

    const toolNames = ["Bash", "Read", "Edit", "Write", "Grep", "Bash", "Agent", "WebFetch"];
    toolNames.forEach((name, index) => {
      const id = `c${index}`;
      for (const done of [false, true]) {
        harness.peer.answerWork("t1", {
          kind: "step",
          step: { kind: "tool", id, name, input: {}, title: name, done },
        });
      }
      harness.peer.answerWork("t1", {
        kind: "step",
        step: { kind: "message", text: "Next step.", tools: [name] },
      });
    });
    expect(harness.sent).toEqual([]);

    harness.peer.answerWork("t1", { kind: "final", text: "The build passed." });
    expect(harness.sent).toEqual([
      {
        type: "agent.result",
        seq: 3,
        task_id: "t1",
        outcome: "done",
        text: "The build passed.",
        used_tools: true,
      },
    ]);
  });

  it("sends the silent others-work notice once per call with no task_id and no fyi message", () => {
    const harness = createHarness();
    handshake(harness);
    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "Check logs" });
    harness.sent.length = 0;

    harness.peer.answerWork("t1", { kind: "joinedOthersWork" });
    expect(harness.sent).toEqual([
      {
        type: "agent.message",
        seq: 3,
        text: OTHERS_WORK_NOTICE,
        delivery: "silent",
      },
    ]);

    harness.sent.length = 0;
    harness.peer.receive({ type: "agent.task", seq: 2, task_id: "t2", text: "Second task" });
    harness.sent.length = 0;
    harness.peer.answerWork("t2", { kind: "joinedOthersWork" });
    expect(harness.sent).toEqual([]);
  });

  it("handles agent.stop for a named task (with follow-ups and empty text) or all open tasks", () => {
    const harness = createHarness();
    handshake(harness);
    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "First" });
    harness.peer.receive({ type: "agent.follow_up", seq: 2, task_id: "t1", text: "More on first" });
    harness.peer.receive({ type: "agent.task", seq: 3, task_id: "t2", text: "Second" });
    harness.sent.length = 0;
    harness.signals.length = 0;

    harness.peer.receive({ type: "agent.stop", seq: 4, task_id: "t1" });
    expect(harness.signals).toEqual([{ kind: "cancelWork", requestIds: ["t1", "t1_followup_1"] }]);
    expect(harness.sent).toEqual([
      {
        type: "agent.result",
        seq: 4,
        task_id: "t1",
        outcome: "stopped",
        text: "",
      },
    ]);

    harness.sent.length = 0;
    harness.signals.length = 0;
    harness.peer.receive({ type: "agent.stop", seq: 5 });
    expect(harness.signals).toEqual([{ kind: "cancelWork" }]);
    expect(harness.sent).toEqual([
      {
        type: "agent.result",
        seq: 5,
        task_id: "t2",
        outcome: "stopped",
        text: STOPPED_RESULT_TEXT,
      },
    ]);
  });

  it("ends a stopped task with one empty stopped result when the cancelled work answers at once", () => {
    const harness = createHarness({
      onSignal: (signal, peer) => {
        if (signal.kind !== "cancelWork") return;
        for (const id of signal.requestIds ?? []) {
          peer.answerWork(id, { kind: "final", text: "The work was cancelled.", failed: true });
        }
      },
    });
    handshake(harness);
    harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "First" });
    harness.sent.length = 0;

    harness.peer.receive({ type: "agent.stop", seq: 2, task_id: "t1" });
    expect(harness.sent).toEqual([
      { type: "agent.result", seq: 3, task_id: "t1", outcome: "stopped", text: "" },
    ]);
  });

  it("answers agent.halt with stopped when a task or session turn is running, else nothing_ran", () => {
    const harness = createHarness();
    handshake(harness);
    harness.sent.length = 0;

    harness.peer.receive({ type: "agent.halt", seq: 1 });
    expect(harness.signals).toEqual([{ kind: "cancelWork" }]);
    expect(harness.sent).toEqual([
      { type: "agent.halted", seq: 2, ref_seq: 1, outcome: "nothing_ran" },
    ]);

    harness.sent.length = 0;
    harness.peer.reportSession({ kind: "activity", running: true });
    harness.sent.length = 0;
    harness.peer.receive({ type: "agent.halt", seq: 2 });
    expect(harness.sent).toEqual([
      { type: "agent.halted", seq: 4, ref_seq: 2, outcome: "stopped" },
    ]);
  });
});

describe("AgentPeer session news and earlier history", () => {
  it("reports typed user messages, answers, truncation with more: true, and throttled activity", () => {
    const harness = createHarness();
    handshake(harness);
    harness.sent.length = 0;

    harness.peer.reportSession({ kind: "message", text: "Explain the build" });
    harness.peer.reportSession({ kind: "answer", text: "x".repeat(2_010) });
    harness.peer.reportSession({ kind: "activity", running: true });
    harness.timers.advance(ACTIVITY_REPEAT_WINDOW_MS - 1);
    harness.peer.reportSession({ kind: "activity", running: true });
    harness.timers.advance(1);
    harness.peer.reportSession({ kind: "activity", running: true });
    harness.peer.reportSession({ kind: "activity", running: false });

    expect(harness.sent).toEqual([
      {
        type: "agent.written",
        seq: 2,
        message_id: "written-1",
        by: "user",
        text: "Explain the build",
      },
      {
        type: "agent.written",
        seq: 3,
        message_id: "written-2",
        by: "agent",
        text: "x".repeat(2_000),
        more: true,
        answers: "written-1",
      },
      { type: "agent.activity", seq: 4, state: "working" },
      { type: "agent.activity", seq: 5, state: "working" },
      { type: "agent.activity", seq: 6, state: "idle" },
    ]);
  });

  it("sends earlier session history after the opening note when the server supports written_earlier", () => {
    const entries: HistoryEntry[] = [
      { speaker: "user", text: "First question" },
      { speaker: "model", text: "First answer" },
    ];
    const harness = createHarness({ history: () => entries });
    handshake(harness, ["written", "written_earlier", "written_earlier_more"]);

    expect(harness.sent.slice(1)).toEqual([
      { type: "agent.message", seq: 1, text: OPENING_AGENT_NOTE, delivery: "silent" },
      {
        type: "agent.written",
        seq: 2,
        message_id: "earlier-1",
        by: "user",
        text: "First question",
        earlier: { n: 1, of: 2 },
      },
      {
        type: "agent.written",
        seq: 3,
        message_id: "earlier-2",
        by: "agent",
        text: "First answer",
        answers: "earlier-1",
        earlier: { n: 2, of: 2 },
      },
    ]);
  });

  it("tells earlier calls' talk as spoken user lines and voice lines when the server takes talk", () => {
    const entries: HistoryEntry[] = [
      { speaker: "user", text: "Said by the user", spoken: true },
      { speaker: "model", text: "Said by the voice", spoken: true },
    ];
    const harness = createHarness({ history: () => entries });
    handshake(harness, ["written", "written_earlier", "written_talk", "written_earlier_more"]);

    expect(harness.sent.filter((frame) => frame.type === "agent.written")).toEqual([
      {
        type: "agent.written",
        seq: 2,
        message_id: "earlier-1",
        by: "user",
        text: "Said by the user",
        spoken: true,
        earlier: { n: 1, of: 2 },
      },
      {
        type: "agent.written",
        seq: 3,
        message_id: "earlier-2",
        by: "voice",
        text: "Said by the voice",
        earlier: { n: 2, of: 2 },
      },
    ]);
  });

  it("tells no earlier talk when the server does not take it", () => {
    const entries: HistoryEntry[] = [{ speaker: "model", text: "Said", spoken: true }];
    const harness = createHarness({ history: () => entries });
    handshake(harness, ["written", "written_earlier"]);

    expect(harness.sent.filter((frame) => frame.type === "agent.written")).toEqual([]);
  });

  it("emits age_s on earlier history rows with finite timestamps and omits it otherwise", () => {
    const baseWall = 1_700_000_000_000;
    const entries: HistoryEntry[] = [
      { speaker: "user", text: "Older question", at: baseWall - 125_900 },
      { speaker: "model", text: "Older answer", at: baseWall - 42_000 },
      { speaker: "user", text: "Future clock skew", at: baseWall + 5_000 },
      { speaker: "model", text: "Untimed answer" },
      { speaker: "user", text: "Invalid time", at: Number.NaN },
    ];
    const harness = createHarness({ history: () => entries });
    harness.timers.wall = baseWall;
    handshake(harness, ["written", "written_earlier"]);

    const written = harness.sent.filter((frame) => frame.type === "agent.written");
    expect(written.map((frame) => frame.earlier)).toEqual([
      { n: 1, of: 5, age_s: 125 },
      { n: 2, of: 5, age_s: 42 },
      { n: 3, of: 5, age_s: 0 },
      { n: 4, of: 5 },
      { n: 5, of: 5 },
    ]);
  });

  it("caps earlier history at 20 without written_earlier_more and 50 with it", () => {
    const entries: HistoryEntry[] = Array.from({ length: 60 }, (_, index) => ({
      speaker: index % 2 === 0 ? "user" : "model",
      text: `Entry ${index + 1}`,
    }));

    const twenty = createHarness({ history: () => entries });
    handshake(twenty, ["written", "written_earlier"]);
    const twentyWritten = twenty.sent.filter((frame) => frame.type === "agent.written");
    expect(twentyWritten).toHaveLength(20);
    expect(twentyWritten[0]?.text).toBe("Entry 41");
    expect(twentyWritten[0]?.earlier).toEqual({ n: 1, of: 20 });
    expect(twentyWritten[19]?.earlier).toEqual({ n: 20, of: 20 });

    const fifty = createHarness({ history: () => entries });
    handshake(fifty, ["written", "written_earlier", "written_earlier_more"]);
    const fiftyWritten = fifty.sent.filter((frame) => frame.type === "agent.written");
    expect(fiftyWritten).toHaveLength(50);
    expect(fiftyWritten[0]?.text).toBe("Entry 11");
    expect(fiftyWritten[0]?.earlier).toEqual({ n: 1, of: 50 });
    expect(fiftyWritten[49]?.earlier).toEqual({ n: 50, of: 50 });
  });

  it("counts code points without splitting surrogate pairs when truncating", () => {
    const harness = createHarness();
    handshake(harness);
    harness.sent.length = 0;

    const astral = "\u{1F600}".repeat(2_005);
    harness.peer.reportSession({ kind: "message", text: astral });
    const frame = harness.sent[0];
    expect(frame?.type).toBe("agent.written");
    expect(frame?.more).toBe(true);
    expect([...String(frame?.text)].length).toBe(2_000);
  });

  describe("words added to an open task", () => {
    function results(harness: Harness): Array<Record<string, unknown>> {
      return harness.sent.filter((frame) => frame.type === "agent.result");
    }

    function openTask(): Harness {
      const harness = createHarness();
      handshake(harness);
      harness.peer.receive({ type: "agent.task", seq: 1, task_id: "t1", text: "Run the build" });
      harness.signals.length = 0;
      harness.sent.length = 0;
      return harness;
    }

    it("reach the session as a request of their own and write nothing back", () => {
      const harness = openTask();
      harness.peer.receive({
        type: "agent.follow_up",
        seq: 2,
        task_id: "t1",
        text: "And run the tests too",
        message_uuids: ["line-2"],
      });
      expect(harness.signals).toEqual([
        {
          kind: "work",
          request: { id: "t1_followup_1", text: "And run the tests too", fromLines: ["line-2"] },
        },
      ]);
      expect(harness.sent).toEqual([]);
    });

    it("hold the task's one result until every request of it has ended", () => {
      const harness = openTask();
      harness.peer.receive({ type: "agent.follow_up", seq: 2, task_id: "t1", text: "Tests too" });
      harness.peer.answerWork("t1", { kind: "final", text: "The build passed." });
      expect(results(harness)).toEqual([]);
      harness.peer.answerWork("t1_followup_1", { kind: "final", text: "Build and tests passed." });
      expect(results(harness)).toEqual([
        {
          type: "agent.result",
          seq: 3,
          task_id: "t1",
          outcome: "done",
          text: "The build passed.\n\nBuild and tests passed.",
        },
      ]);
    });

    it("keep the words of an earlier answer when the last request has nothing to add", () => {
      const harness = openTask();
      harness.peer.receive({ type: "agent.follow_up", seq: 2, task_id: "t1", text: "Thanks" });
      harness.peer.answerWork("t1", { kind: "final", text: "The build passed." });
      harness.peer.answerWork("t1_followup_1", { kind: "silent", reason: "nothing to add" });
      expect(results(harness).map((frame) => frame.text)).toEqual(["The build passed."]);
    });

    it("count a follow-up's tool steps under the task", () => {
      const harness = openTask();
      harness.peer.receive({ type: "agent.follow_up", seq: 2, task_id: "t1", text: "Tests too" });
      harness.peer.answerWork("t1_followup_1", {
        kind: "step",
        step: { kind: "tool", id: "c1", name: "Bash", input: {}, title: "Bash", done: false },
      });
      harness.peer.answerWork("t1", { kind: "final", text: "The build passed." });
      harness.peer.answerWork("t1_followup_1", { kind: "final", text: "Tests passed." });
      expect(results(harness)).toMatchObject([{ task_id: "t1", used_tools: true }]);
    });

    it("are ignored for a task that is unknown or already answered", () => {
      const harness = openTask();
      harness.peer.receive({ type: "agent.follow_up", seq: 2, task_id: "t9", text: "Unknown" });
      harness.peer.answerWork("t1", { kind: "final", text: "Done." });
      harness.peer.receive({ type: "agent.follow_up", seq: 3, task_id: "t1", text: "Too late" });
      expect(harness.signals).toEqual([]);
      expect(results(harness)).toHaveLength(1);
    });

    it("stop with their task", () => {
      const harness = openTask();
      harness.peer.receive({ type: "agent.follow_up", seq: 2, task_id: "t1", text: "Tests too" });
      harness.peer.receive({ type: "agent.stop", seq: 3, task_id: "t1" });
      harness.peer.answerWork("t1_followup_1", { kind: "final", text: "Late." });
      expect(results(harness).map((frame) => frame.outcome)).toEqual(["stopped"]);
    });
  });
});
