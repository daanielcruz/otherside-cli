import {
  buildComputerUseSummary,
  computerUseOutcome,
  type TaskNotificationStatus,
} from "@/engine/background/tasks/notification.ts";
import type { WindowFailureCode } from "@/engine/computer-use/failure.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import type { ToolCallRecord, ToolResultRecord } from "@/engine/session/record/schema.ts";
import type { WorkReply, WorkRequest } from "@/engine/voice/conversation/contract.ts";
import { WORK_CANCELLED } from "@/engine/voice/spoken-work.ts";
import {
  isMainConversation,
  isTaskOutcome,
  isUserWords,
  TurnSteps,
} from "@/engine/voice/turn-steps.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

type Stage = "waiting" | "queued" | "submitted" | "turn" | "window" | "closed";

interface OpenRequest {
  readonly request: WorkRequest;
  readonly reply: (answer: WorkReply) => void;
  readonly settled: PromiseWithResolvers<void>;
  stage: Stage;
  queueId: string | null;
  window?: WindowReceipt;
}

export interface WindowReceipt {
  readonly callId: string;
  readonly taskId: string;
  delivery: "pending" | "delegated" | "withdrawn";
  status?: TaskNotificationStatus;
  failure?: WindowFailureCode;
}

// The delegate and follower poll the same records in either order. Share only their
// exact in-memory receipt, never a task id across conversations or a persisted replay.
const receipts = new WeakMap<ToolResultRecord, WindowReceipt>();

interface ReadTurn {
  /** Spoken requests in the order they opened or joined this turn. */
  readonly requests: OpenRequest[];
  /** Whether the session was seen working on it, so being idle ends it. */
  seenRunning: boolean;
  /** Whether this turn started from a Computer Use task-completion attachment. */
  fromOutcome: boolean;
  /** Whether a typed (non-voice) user message opened or entered this turn. */
  typed: boolean;
  readonly steps: TurnSteps;
  readonly windowCalls: Map<string, OpenRequest>;
  speaker: OpenRequest | undefined;
}

/**
 * The requests a conversation handed over. Each request is the session turn its words open or
 * join, and closes when that turn ends: with the turn's last words, silent when it said
 * nothing, or failed when it ended in an error. Reads the session's records as they are
 * written, turn by turn.
 */
export class OpenRequests {
  private position: number;
  private turn: ReadTurn | null = null;
  private readonly requests = new Map<string, OpenRequest>();

  constructor(recordsBefore: number) {
    this.position = recordsBefore;
  }

  /** Takes a request in; it waits for its turn. Resolves once the request is closed. */
  hand(request: WorkRequest, reply: (answer: WorkReply) => void): Promise<void> {
    const open: OpenRequest = {
      request,
      reply,
      settled: Promise.withResolvers<void>(),
      stage: "waiting",
      queueId: null,
    };
    this.requests.set(request.id, open);
    return open.settled.promise;
  }

  /** The request is on the session's input queue under `queueId` waiting for the next gap. */
  queued(requestId: string, queueId: string): void {
    const open = this.requests.get(requestId);
    if (open?.stage !== "waiting" && open?.stage !== "submitted") return;
    open.stage = "queued";
    open.queueId = queueId;
  }

  /** Whether another open spoken request of this call is already active or queued. */
  hasActiveRequest(excludingId?: string): boolean {
    for (const open of this.requests.values()) {
      if (open.request.id === excludingId) continue;
      if (open.stage === "queued" || open.stage === "submitted" || open.stage === "turn")
        return true;
    }
    return false;
  }

  /** Notes that this request entered a running turn the call did not start. */
  noteJoinedOthersWork(requestId: string): void {
    const open = this.requests.get(requestId);
    if (open && open.stage !== "closed") open.reply({ kind: "joinedOthersWork" });
  }

  /** The request's words go to the session now: the next spoken message is its turn. */
  submitted(requestId: string): void {
    const open = this.requests.get(requestId);
    if (open?.stage === "waiting" || open?.stage === "queued") open.stage = "submitted";
  }

  /** Whether the request's words went to the session and it is not closed yet. */
  sent(requestId: string): boolean {
    const stage = this.requests.get(requestId)?.stage;
    return stage === "submitted" || stage === "turn" || stage === "window";
  }

  /** Whether the request's own turn is running now. */
  inTurn(requestId: string): boolean {
    return this.requests.get(requestId)?.stage === "turn";
  }

  /** Whether the request is awaiting a running Computer Use task in the background. */
  inWindow(requestId: string): boolean {
    return this.requests.get(requestId)?.stage === "window";
  }

  /** Sends progress for an open request, such as a permission waiting on screen. */
  tell(requestId: string, text: string): void {
    const open = this.requests.get(requestId);
    if (open && open.stage !== "closed") open.reply({ kind: "progress", text });
  }

  /**
   * Sends progress once for the whole call, through the oldest request whose words went to the
   * session. False when no such request is open.
   */
  tellOldestSent(text: string): boolean {
    for (const requestId of this.requests.keys()) {
      if (!this.sent(requestId)) continue;
      this.tell(requestId, text);
      return true;
    }
    return false;
  }

  /** Reads what was written since the last reading, and whether the session works now. */
  read(records: readonly SessionRecord[], running: boolean): void {
    for (const record of this.unread(records)) this.take(record);
    if (this.turn) this.reportMoves(this.turn);
    if (this.turn && running) this.turn.seenRunning = true;
    if (this.turn && !running && (this.turn.seenRunning || this.turn.fromOutcome)) this.endTurn();
  }

  /** The turn that ran has ended, seen or not: reads its last records and ends it. */
  turnEnded(records: readonly SessionRecord[]): void {
    for (const record of this.unread(records)) this.take(record);
    this.endTurn();
  }

  /** The voice withdrew the request: it closes as cancelled. */
  withdraw(requestId: string): void {
    const open = this.requests.get(requestId);
    if (!open || open.stage === "closed") return;
    if (open.window) open.window.delivery = "withdrawn";
    this.close(open, { kind: "final", text: WORK_CANCELLED, failed: true });
  }

  /** The call ended: the request closes unanswered. */
  outlive(requestId: string): void {
    const open = this.requests.get(requestId);
    if (!open) return;
    if (open.window) open.window.delivery = "withdrawn";
    open.stage = "closed";
    this.requests.delete(requestId);
    open.settled.resolve();
  }

  private unread(records: readonly SessionRecord[]): SessionRecord[] {
    const batch = records.slice(this.position).filter(isMainConversation);
    this.position = records.length;
    return batch;
  }

  private findWindowOwner(taskId: string, callId?: string): OpenRequest | undefined {
    for (const open of this.requests.values()) {
      if (open.stage !== "window" || !open.window) continue;
      if (open.window.taskId !== taskId) continue;
      if (callId && open.window.callId !== callId) continue;
      return open;
    }
    return undefined;
  }

  private take(record: SessionRecord): void {
    const message = isUserWords(record) ? record : null;
    const opening = this.turn === null;
    if (opening && !message && !isTaskOutcome(record)) return;
    const turn: ReadTurn = (this.turn ??= {
      requests: [],
      seenRunning: false,
      fromOutcome: false,
      typed: false,
      steps: new TurnSteps(),
      windowCalls: new Map(),
      speaker: undefined,
    });
    if (message) turn.speaker = undefined;
    if (message?.fromVoice !== true) {
      if (message) turn.typed = true;
      const outcome = windowOutcome(record);
      if (outcome) {
        const waiting = this.findWindowOwner(outcome.taskId, outcome.callId);
        if (waiting?.window) {
          outcome.applyTo(waiting.window);
          if (turn.typed || turn.requests.length > 0) {
            this.closeWindowFallback(waiting, waiting.window);
          } else {
            waiting.stage = "turn";
            turn.requests.push(waiting);
            turn.speaker = waiting;
            turn.fromOutcome = true;
          }
        }
      }
      trackWindow(turn, record);
      const pendingWindow = !!turn.speaker?.window && !turn.speaker.window.status;
      if (record.type !== "assistant_message" || !pendingWindow) turn.steps.take(record);
      return;
    }
    const request = this.matchSpoken(
      message.queueId,
      opening ? ["submitted", "queued"] : ["queued", "submitted"],
    );
    if (!request) return;
    if (!opening) {
      // Only moves after the join belong to the incoming request.
      this.reportMoves(turn);
      if (!turn.requests.some(isOpen)) turn.steps.discardAnswer();
    }
    request.stage = "turn";
    turn.speaker = request;
    turn.requests.push(request);
    request.reply({ kind: "step", step: { kind: "accepted" } });
    request.reply({ kind: "step", step: { kind: "composing" } });
  }

  private matchSpoken(
    queueId: string | undefined,
    stages: readonly Stage[],
  ): OpenRequest | undefined {
    if (typeof queueId === "string" && queueId.length > 0) {
      for (const open of this.requests.values()) {
        if (open.queueId === queueId && stages.includes(open.stage)) return open;
      }
    }
    for (const stage of stages) {
      for (const open of this.requests.values()) {
        if (open.stage === stage) return open;
      }
    }
    return undefined;
  }

  /** The turn's primary spoken request hears the turn's moves, each once. */
  private reportMoves(turn: ReadTurn): void {
    const steps = turn.steps.drain();
    const speaker = turn.requests.find(isOpen);
    if (!speaker) return;
    for (const step of steps) speaker.reply({ kind: "step", step });
  }

  /** Only the first open request gets the answer; a terminal failure reaches all of them. */
  private endTurn(): void {
    const turn = this.turn;
    this.turn = null;
    if (!turn) return;
    this.reportMoves(turn);
    const requests = turn.requests.filter(isOpen);
    const result = turn.steps.latestResult;
    for (const request of requests) {
      if (request.window) {
        request.window.delivery = "delegated";
        if (!request.window.status) {
          request.stage = "window";
          continue;
        }
        if (result && (request === requests[0] || result.failed)) {
          this.close(request, { kind: "final", ...result });
        } else {
          this.closeWindowFallback(request, request.window);
        }
        continue;
      }
      if (result && (request === requests[0] || result.failed)) {
        this.close(request, { kind: "final", ...result });
        continue;
      }
      this.close(request, { kind: "silent", reason: "nothing to add" });
    }
  }

  private closeWindowFallback(open: OpenRequest, receipt: WindowReceipt): void {
    const status = receipt.status ?? "failed";
    const summary = buildComputerUseSummary(status, receipt.failure);
    const text = summary.endsWith(".") ? summary : `${summary}.`;
    const failed = status !== "completed";
    if (!failed) open.reply({ kind: "step", step: { kind: "message", text, tools: [] } });
    this.close(open, { kind: "final", text, ...(failed && { failed: true as const }) });
  }

  private close(open: OpenRequest, reply: WorkReply): void {
    if (open.stage === "closed") return;
    open.stage = "closed";
    this.requests.delete(open.request.id);
    open.reply(reply);
    open.settled.resolve();
  }
}

function trackWindow(turn: ReadTurn, record: SessionRecord): void {
  if (record.type === "tool_call" && isWindowRun(record) && turn.speaker && isOpen(turn.speaker)) {
    turn.windowCalls.set(record.call_id, turn.speaker);
    return;
  }
  if (record.type === "tool_result") {
    const owner = turn.windowCalls.get(record.call_id);
    if (!owner) return;
    turn.windowCalls.delete(record.call_id);
    const receipt = windowReceipt(record);
    if (!receipt) return;
    if (isOpen(owner)) owner.window = receipt;
    else receipt.delivery = "withdrawn";
    return;
  }
  const outcome = windowOutcome(record);
  if (!outcome) return;
  for (const { window } of turn.requests) {
    if (window) outcome.applyTo(window);
  }
}

export function isWindowRun(record: ToolCallRecord): boolean {
  return (
    !record.modelOnly &&
    record.tool_name === "ComputerUse" &&
    isRecord(record.args) &&
    record.args.action === "run"
  );
}

export function windowOutcome(record: SessionRecord) {
  if (
    !isTaskOutcome(record) ||
    record.type !== "attachment" ||
    record.attachment.type !== "queued_command" ||
    typeof record.attachment.prompt !== "string"
  )
    return;
  const outcome = computerUseOutcome(record.attachment.prompt);
  if (!outcome) return;
  const { taskId, toolUseId: callId, status, failure } = outcome;
  return {
    taskId,
    callId,
    applyTo(receipt: WindowReceipt) {
      if (receipt.taskId !== taskId || (callId && receipt.callId !== callId)) return;
      receipt.status ??= status;
      if (failure) receipt.failure ??= failure;
    },
  };
}

export function windowReceipt(record: ToolResultRecord): WindowReceipt | undefined {
  if (record.is_error || record.modelOnly) return;
  const existing = receipts.get(record);
  if (existing) return existing;
  const { result } = record;
  const content = isRecord(result) ? result.content : result;
  if (typeof content !== "string") return;
  try {
    const receipt: unknown = JSON.parse(content);
    if (
      !isRecord(receipt) ||
      receipt.state !== "running" ||
      typeof receipt.taskId !== "string" ||
      !/^cu_[\w-]+$/.test(receipt.taskId)
    )
      return;
    const window: WindowReceipt = {
      callId: record.call_id,
      taskId: receipt.taskId,
      delivery: "pending",
    };
    receipts.set(record, window);
    return window;
  } catch {
    return undefined;
  }
}

function isOpen(request: OpenRequest): boolean {
  return request.stage === "turn";
}
