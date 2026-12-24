import type { CallSignal, SessionNews, WorkReply } from "@/engine/voice/conversation/contract.ts";
import type { SpokenHistoryLine } from "@/engine/voice/conversation-history.ts";
import {
  clipCodePoints,
  replaceLoneSurrogates,
  selectEarlierWritten,
  WRITTEN_TEXT_LIMIT,
} from "./earlier-written.ts";

export const AGENT_PEER_PROTOCOL = "agent-peer/1";
export const AGENT_PEER_NAME = "Claude Code";
export const AGENT_PEER_FEATURES = [
  "news",
  "written",
  "written_earlier",
  "written_earlier_more",
  "written_talk",
  "activity",
  "halt",
] as const;

export const OPENING_AGENT_NOTE =
  "Works in the Claude Code session where the user started this call, and knows what was written there. You see none of that but its reports and what the service's notes show, so it may be busy with something typed: unless you are talking, \u201cstop\u201d is for that work. It hears of this call only the words handed to it, so words that mean little alone, like \u201cplease do\u201d or \u201cno, skip that\u201d, may answer something there. It reads the session's files and, where its mode allows, changes them and runs commands. Some of its questions reach the user through you. Anything else it asks needs the screen.";

export const OTHERS_WORK_NOTICE =
  "What the user says now goes into other work that runs in the session, which this call did not start, and Claude Code reads it in the middle of that work. From then on your stop tool stops all of that work, not those words alone. So where they take back or change only something that they said (\u201cnever mind\u201d, \u201cleave that out\u201d, \u201cno, at nine\u201d), hand their words to it. Use the stop tool only where they want the work itself stopped.";

export const FINISHED_RESULT_TEXT = "Finished.";
export const STOPPED_RESULT_TEXT = "The work stopped before it was finished.";

export const SERVED_TIMEOUT_MS = 8_000;
export const HELLO_TIMEOUT_MS = 10_000;
export const ACK_DELAY_MS = 100;
export const ACTIVITY_REPEAT_WINDOW_MS = 7_000;
export const LIVENESS_GRACE_MS = 5_000;
export const PING_TIMEOUT_MS = 3_000;

const MAX_TIMER_MS = 0x7fff_ffff;
const MAX_ID_BYTES = 64;
const MAX_SETTLED_TASKS = 256;
const MAX_QUEUED_DURING_PING = 256;
const RESULT_TEXT_LIMIT = 6_000;
const EARLIER_LIMIT_DEFAULT = 20;
const EARLIER_LIMIT_EXTENDED = 50;

const HAS_LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

const SEQUENCED_SERVER_TYPES: ReadonlySet<string> = new Set([
  "agent.task",
  "agent.follow_up",
  "agent.stop",
  "agent.halt",
  "agent.quick_ask",
  "agent.answer",
  "agent.user_turn",
  "agent.delivered",
  "agent.error",
]);

export const PEER_TIMER_NAMES = ["served", "hello", "ack", "peerKeepalive", "ping"] as const;
export type PeerTimerName = (typeof PEER_TIMER_NAMES)[number];

export interface AgentPeerTimers {
  wallNow?(): number;
  monotonicNow(): number;
  schedule(name: PeerTimerName, delayMs: number, run: () => void): void;
  cancel(name: PeerTimerName): void;
  has(name: PeerTimerName): boolean;
}

export type HistoryEntry = SpokenHistoryLine;
export type AgentPeerEndReason = "lost" | "no_agent";

export interface AgentPeerOptions {
  timers: AgentPeerTimers;
  send(data: Record<string, unknown>): boolean;
  onSignal(signal: CallSignal): void;
  onReady?: (() => void) | undefined;
  onEnded(reason: AgentPeerEndReason): void;
  history?: (() => ReadonlyArray<HistoryEntry>) | undefined;
}

type Phase = "waiting" | "handshaking" | "up" | "closed";
type ActivityState = "working" | "idle";

interface OpenTask {
  usedTools: boolean;
  /** The work requests the task still waits for: its own words, then each follow-up. */
  readonly pending: Set<string>;
  followUps: number;
  /** What each of the task's requests ended with, in order; a silent end adds nothing. */
  readonly answers: Array<{ text: string; failed: boolean }>;
}

function isValidTaskId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_ID_BYTES &&
    replaceLoneSurrogates(value) === value
  );
}

function isValidWelcome(
  frame: Record<string, unknown>,
): frame is Record<string, unknown> & { liveness_s: number; features?: string[] } {
  return (
    typeof frame.session_id === "string" &&
    frame.session_id.length > 0 &&
    frame.protocol === AGENT_PEER_PROTOCOL &&
    frame.up_to_seq === 0 &&
    typeof frame.liveness_s === "number" &&
    Number.isSafeInteger(frame.liveness_s) &&
    frame.liveness_s >= 1 &&
    (frame.features === undefined ||
      (Array.isArray(frame.features) && frame.features.every((item) => typeof item === "string")))
  );
}

function formatResultText(text: string): string {
  const clipped = clipCodePoints(text, RESULT_TEXT_LIMIT).text;
  return HAS_LETTER_OR_DIGIT.test(clipped) ? clipped : FINISHED_RESULT_TEXT;
}

export class AgentPeer {
  private phase: Phase = "waiting";
  private sent = 0;
  private acknowledged = 0;
  private received = 0;
  private livenessMs = 0;
  private lastWriteAt = 0;
  private pingSeq: number | null = null;
  private readonly queuedDuringPing: Array<Record<string, unknown>> = [];
  private serverFeatures = new Set<string>();
  private readonly openTasks = new Map<string, OpenTask>();
  private readonly settledTasks = new Set<string>();
  /** The task each follow-up's work request belongs to. */
  private readonly followUpTasks = new Map<string, string>();
  private sessionRunning = false;
  private lastActivity: { state: ActivityState; at: number } | null = null;
  private writtenSequence = 0;
  private lastUserMessageId: string | null = null;
  private toldOfOthersWork = false;

  constructor(private readonly options: AgentPeerOptions) {
    this.options.timers.schedule("served", SERVED_TIMEOUT_MS, () => this.end("no_agent"));
  }

  get state(): Phase {
    return this.phase;
  }

  get features(): ReadonlySet<string> {
    return this.serverFeatures;
  }

  receive(frame: Record<string, unknown>, waitedForPing = false): void {
    if (this.phase === "closed" || typeof frame.type !== "string") return;

    if (this.phase === "waiting") {
      if (frame.type !== "agent_peer.state") return;
      this.options.timers.cancel("served");
      this.phase = "handshaking";
      this.options.timers.schedule("hello", HELLO_TIMEOUT_MS, () => this.end("no_agent"));
      this.write({
        type: "agent.hello",
        protocol: AGENT_PEER_PROTOCOL,
        name: AGENT_PEER_NAME,
        features: [...AGENT_PEER_FEATURES],
        up_to_seq: 0,
      });
      return;
    }

    const needsSeq = SEQUENCED_SERVER_TYPES.has(frame.type) || frame.seq !== undefined;

    if (this.phase === "up" && frame.type !== "agent.ack" && !this.checkLiveness()) {
      if (!needsSeq && frame.type !== "agent.session") return;
      if (
        this.queuedDuringPing.length >= MAX_QUEUED_DURING_PING ||
        (frame.type === "agent.session" && frame.state === "ended")
      ) {
        this.end("lost");
        return;
      }
      if (this.options.timers.has("ping")) this.queuedDuringPing.push(frame);
      return;
    }

    if (frame.type === "agent.session") {
      if (frame.state === "ended") {
        if (frame.reason === "session_end") this.close();
        else this.end("no_agent");
      }
      return;
    }

    if (this.phase === "handshaking") {
      if (frame.type !== "agent.welcome") {
        if (needsSeq && frame.type !== "agent.ack") this.end("no_agent");
        return;
      }
      this.handleWelcome(frame);
      return;
    }

    if (frame.type === "agent.ack") {
      this.handleAck(frame.up_to_seq);
      return;
    }

    if (frame.type === "agent.welcome" || !needsSeq) return;

    const seq = frame.seq;
    if (
      typeof seq !== "number" ||
      !Number.isSafeInteger(seq) ||
      seq < 1 ||
      seq > this.received + 1
    ) {
      this.end("no_agent");
      return;
    }

    if (!this.options.timers.has("ack")) {
      this.options.timers.schedule("ack", ACK_DELAY_MS, () => this.sendAck());
    }
    if (seq <= this.received) return;
    this.received = seq;

    switch (frame.type) {
      case "agent.task":
        this.handleTask(frame);
        break;
      case "agent.follow_up":
        this.handleFollowUp(frame);
        break;
      case "agent.stop":
        this.handleStop(frame);
        break;
      case "agent.halt":
        this.handleHalt(seq, waitedForPing);
        break;
      default:
        break;
    }
  }

  answerWork(requestId: string, reply: WorkReply): void {
    if (this.phase !== "up") return;
    const taskId = this.followUpTasks.get(requestId) ?? requestId;
    const task = this.openTasks.get(taskId);
    if (!task) return;

    if (reply.kind === "joinedOthersWork") {
      if (!this.toldOfOthersWork) {
        this.toldOfOthersWork = true;
        this.writeSequenced({
          type: "agent.message",
          text: OTHERS_WORK_NOTICE,
          delivery: "silent",
        });
      }
      return;
    }

    if (reply.kind === "step") {
      // A tool call is only remembered for the result: nothing is written while the task runs.
      if (reply.step.kind === "tool" && !reply.step.done) task.usedTools = true;
      return;
    }

    if (reply.kind === "progress") {
      this.writeSequenced({
        type: "agent.message",
        task_id: taskId,
        text: clipCodePoints(reply.text, RESULT_TEXT_LIMIT).text,
        delivery: "fyi",
        priority: "next",
      });
      return;
    }

    task.pending.delete(requestId);
    if (reply.kind === "final") {
      task.answers.push({ text: reply.text, failed: reply.failed === true });
    }
    // Words added to the task are still being worked on: its one result waits for them.
    if (task.pending.size > 0) return;
    const { answers } = task;
    this.settleTask(taskId);
    if (answers.length === 0) {
      this.writeSequenced({
        type: "agent.result",
        task_id: taskId,
        outcome: "done",
        text: FINISHED_RESULT_TEXT,
        ...(task.usedTools ? { used_tools: true } : {}),
      });
      return;
    }

    this.writeSequenced({
      type: "agent.result",
      task_id: taskId,
      outcome: answers.every((answer) => answer.failed) ? "failed" : "done",
      text: formatResultText(answers.map((answer) => answer.text).join("\n\n")),
      ...(task.usedTools ? { used_tools: true } : {}),
    });
  }

  reportSession(news: SessionNews): void {
    if (news.kind === "activity") {
      this.sessionRunning = news.running;
      if (this.phase !== "up" || !this.serverFeatures.has("activity")) return;
      const state: ActivityState = news.running ? "working" : "idle";
      const now = this.options.timers.monotonicNow();
      if (
        this.lastActivity !== null &&
        this.lastActivity.state === state &&
        now - this.lastActivity.at < ACTIVITY_REPEAT_WINDOW_MS
      ) {
        return;
      }
      this.lastActivity = { state, at: now };
      this.writeSequenced({ type: "agent.activity", state });
      return;
    }

    if (this.phase !== "up" || !this.serverFeatures.has("written")) return;

    if (news.kind === "message") {
      const { text, cut } = clipCodePoints(news.text, WRITTEN_TEXT_LIMIT);
      if (text.length === 0) return;
      const messageId = `written-${++this.writtenSequence}`;
      this.lastUserMessageId = messageId;
      this.writeSequenced({
        type: "agent.written",
        message_id: messageId,
        by: "user",
        text,
        ...(cut ? { more: true } : {}),
      });
      return;
    }

    if (news.kind === "answer") {
      const { text, cut } = clipCodePoints(news.text, WRITTEN_TEXT_LIMIT);
      if (text.length === 0) return;
      const messageId = `written-${++this.writtenSequence}`;
      const answers = this.lastUserMessageId;
      this.lastUserMessageId = null;
      this.writeSequenced({
        type: "agent.written",
        message_id: messageId,
        by: "agent",
        text,
        ...(cut ? { more: true } : {}),
        ...(answers !== null ? { answers } : {}),
      });
    }
  }

  close(): void {
    if (this.phase === "closed") return;
    this.phase = "closed";
    for (const timer of PEER_TIMER_NAMES) this.options.timers.cancel(timer);
    this.pingSeq = null;
    this.queuedDuringPing.length = 0;
    this.openTasks.clear();
    this.settledTasks.clear();
    this.followUpTasks.clear();
    this.toldOfOthersWork = false;
  }

  private end(reason: AgentPeerEndReason): void {
    if (this.phase === "closed") return;
    this.close();
    this.options.onEnded(reason);
  }

  private handleWelcome(frame: Record<string, unknown>): void {
    if (!isValidWelcome(frame)) {
      this.end("no_agent");
      return;
    }
    this.options.timers.cancel("hello");
    this.phase = "up";
    this.livenessMs = frame.liveness_s * 1_000;
    this.serverFeatures = new Set(frame.features ?? []);

    this.writeSequenced({
      type: "agent.message",
      text: OPENING_AGENT_NOTE,
      delivery: "silent",
    });

    if (this.phase === "up") this.sendEarlierHistory();
    if (this.phase === "up") this.options.onReady?.();
  }

  private sendEarlierHistory(): void {
    if (!this.options.history) return;
    if (!this.serverFeatures.has("written") || !this.serverFeatures.has("written_earlier")) return;
    let history: ReadonlyArray<HistoryEntry>;
    try {
      history = this.options.history();
    } catch {
      return;
    }
    const selected = selectEarlierWritten(history, {
      limit: this.serverFeatures.has("written_earlier_more")
        ? EARLIER_LIMIT_EXTENDED
        : EARLIER_LIMIT_DEFAULT,
      takesTalk: this.serverFeatures.has("written_talk"),
    });
    const now = this.wallNow();
    for (const [index, item] of selected.entries()) {
      if (this.phase !== "up") return;
      this.writeSequenced({
        type: "agent.written",
        message_id: item.id,
        by: item.by,
        text: item.text,
        ...(item.cut ? { more: true } : {}),
        ...(item.answers !== undefined ? { answers: item.answers } : {}),
        ...(item.spoken ? { spoken: true } : {}),
        earlier: {
          n: index + 1,
          of: selected.length,
          ...(item.at !== undefined
            ? { age_s: Math.max(0, Math.floor((now - item.at) / 1000)) }
            : {}),
        },
      });
    }
  }

  private wallNow(): number {
    return this.options.timers.wallNow?.() ?? Date.now();
  }

  private handleAck(upToSeq: unknown): void {
    if (
      typeof upToSeq !== "number" ||
      !Number.isSafeInteger(upToSeq) ||
      upToSeq < 0 ||
      upToSeq > this.sent
    ) {
      this.end("no_agent");
      return;
    }
    if (upToSeq <= this.acknowledged) return;
    this.acknowledged = upToSeq;
    if (this.pingSeq !== null && this.options.timers.has("ping") && upToSeq >= this.pingSeq) {
      this.pingSeq = null;
      this.options.timers.cancel("ping");
      for (const pending of this.queuedDuringPing.splice(0)) {
        this.receive(pending, true);
      }
      if (this.phase === "up" && !this.options.timers.has("peerKeepalive")) {
        this.sendAck();
      }
    }
  }

  private handleTask(frame: Record<string, unknown>): void {
    const taskId = frame.task_id;
    const text = frame.text;
    if (!isValidTaskId(taskId) || typeof text !== "string" || text.length === 0) return;
    if (this.openTasks.has(taskId) || this.settledTasks.has(taskId)) return;

    this.openTasks.set(taskId, {
      usedTools: false,
      pending: new Set([taskId]),
      followUps: 0,
      answers: [],
    });
    this.writeSequenced({ type: "agent.accepted", task_id: taskId });
    if (this.phase !== "up") return;
    this.handWork(taskId, text, frame.message_uuids);
  }

  /** More words for a task still open: they reach the session as a request of their own. */
  private handleFollowUp(frame: Record<string, unknown>): void {
    const taskId = frame.task_id;
    const text = frame.text;
    if (!isValidTaskId(taskId) || typeof text !== "string" || text.length === 0) return;
    const task = this.openTasks.get(taskId);
    if (!task) return;
    task.followUps += 1;
    const requestId = `${taskId}_followup_${task.followUps}`;
    task.pending.add(requestId);
    this.followUpTasks.set(requestId, taskId);
    this.handWork(requestId, text, frame.message_uuids);
  }

  private handWork(requestId: string, text: string, messageUuids: unknown): void {
    const fromLines = Array.isArray(messageUuids)
      ? messageUuids.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
    this.options.onSignal({
      kind: "work",
      request: { id: requestId, text, ...(fromLines.length > 0 ? { fromLines } : {}) },
    });
  }

  private handleStop(frame: Record<string, unknown>): void {
    const rawTaskId = frame.task_id;
    if (rawTaskId !== undefined && !isValidTaskId(rawTaskId)) return;

    const targetIds =
      rawTaskId !== undefined
        ? this.openTasks.has(rawTaskId)
          ? [rawTaskId]
          : []
        : [...this.openTasks.keys()];
    const requestIds =
      rawTaskId !== undefined ? [...(this.openTasks.get(rawTaskId)?.pending ?? [])] : undefined;

    for (const taskId of targetIds) {
      if (this.phase !== "up") return;
      if (!this.openTasks.has(taskId)) continue;
      this.settleTask(taskId);
      this.writeSequenced({
        type: "agent.result",
        task_id: taskId,
        outcome: "stopped",
        text: rawTaskId !== undefined ? "" : STOPPED_RESULT_TEXT,
      });
    }
    // The result is written first: cancelling answers the work at once, and that answer is not the task's.
    if (rawTaskId === undefined || (requestIds !== undefined && requestIds.length > 0)) {
      this.options.onSignal({
        kind: "cancelWork",
        ...(requestIds !== undefined ? { requestIds } : {}),
      });
    }
  }

  private handleHalt(refSeq: number, waitedForPing: boolean): void {
    if (!this.serverFeatures.has("halt")) return;
    if (waitedForPing) {
      this.writeSequenced({
        type: "agent.halted",
        ref_seq: refSeq,
        outcome: "not_stopped",
      });
      return;
    }
    const wasRunning = this.openTasks.size > 0 || this.sessionRunning;
    this.options.onSignal({ kind: "cancelWork" });
    if (this.phase !== "up") return;
    this.writeSequenced({
      type: "agent.halted",
      ref_seq: refSeq,
      outcome: wasRunning ? "stopped" : "nothing_ran",
    });
  }

  private settleTask(taskId: string): void {
    for (const requestId of this.openTasks.get(taskId)?.pending ?? []) {
      this.followUpTasks.delete(requestId);
    }
    this.openTasks.delete(taskId);
    this.settledTasks.delete(taskId);
    this.settledTasks.add(taskId);
    if (this.settledTasks.size > MAX_SETTLED_TASKS) {
      const oldest = this.settledTasks.values().next().value;
      if (oldest !== undefined) this.settledTasks.delete(oldest);
    }
  }

  private checkLiveness(): boolean {
    if (this.options.timers.has("ping")) return false;
    if (this.wallNow() - this.lastWriteAt <= this.livenessMs + LIVENESS_GRACE_MS) return true;
    this.options.timers.schedule("ping", PING_TIMEOUT_MS, () => this.end("lost"));
    this.pingSeq = ++this.sent;
    this.write({ type: "agent.ping", seq: this.pingSeq });
    return false;
  }

  private sendAck(): void {
    if (this.phase !== "up" || !this.checkLiveness()) return;
    this.options.timers.cancel("ack");
    this.write({ type: "agent.ack", up_to_seq: this.received });
  }

  private writeSequenced(frame: Record<string, unknown> & { type: string }): void {
    const { type, ...rest } = frame;
    this.write({ type, seq: ++this.sent, ...rest });
  }

  private write(frame: Record<string, unknown>): void {
    if (this.phase === "closed") return;
    this.lastWriteAt = this.wallNow();
    if (!this.options.send(frame)) {
      this.end("lost");
      return;
    }
    if (this.phase === "up") {
      this.options.timers.schedule(
        "peerKeepalive",
        Math.min(MAX_TIMER_MS, this.livenessMs / 2),
        () => this.sendAck(),
      );
    }
  }
}
