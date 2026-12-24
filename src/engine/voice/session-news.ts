import type { SessionRecord, UserMessageRecord } from "@/engine/session/index.ts";
import type { SessionNews } from "@/engine/voice/conversation/contract.ts";
import { isWindowRun, type WindowReceipt, windowOutcome, windowReceipt } from "./open-requests.ts";
import { isMainConversation, isTaskOutcome, isUserWords, TurnSteps } from "./turn-steps.ts";

interface FollowedTurn {
  /** Work the voice handed over: its moves and answer are that request's replies. */
  spoken: boolean;
  /** Whether the message that started the turn was read; a turn can be seen running first. */
  begun: boolean;
  readonly steps: TurnSteps;
  /** Whether any record of the turn followed its message. */
  progressed: boolean;
}

/**
 * Follows the session while a conversation runs, from the records it writes and whether its
 * model is working: each message the user types, the moves and answer of the turn it starts,
 * and the start and end of every turn, spoken or typed. Records before `recordsBefore` were
 * the history the voice was given at its start.
 */
export class SessionFollower {
  private position: number;
  private turn: FollowedTurn | null = null;
  private toldRunning = false;
  private readonly launches = new Set<string>();
  private readonly receipts = new Map<string, WindowReceipt>();
  private windowOnly = false;

  constructor(
    recordsBefore: number,
    private readonly tell: (news: SessionNews) => void,
  ) {
    this.position = recordsBefore;
  }

  /** Reads what was written since the last reading, then whether a turn runs now. */
  read(records: readonly SessionRecord[], running: boolean): void {
    if (running && !this.toldRunning) this.activity(true);
    for (; this.position < records.length; this.position += 1) {
      const record = records[this.position];
      if (!record || !isMainConversation(record)) continue;
      this.followWindow(record);
      if (isUserWords(record)) {
        this.windowOnly = false;
        this.flush();
        this.hear(record);
      } else if (isTaskOutcome(record) && this.turn === null) {
        if (!this.toldRunning) this.activity(true);
        const turn = (this.turn = newTurn());
        turn.progressed = true;
      } else if (this.turn) {
        if (!this.toldRunning) this.activity(true);
        this.turn.progressed = true;
        if (!this.turn.spoken && !this.windowOnly) this.turn.steps.take(record);
      }
    }
    this.flush();
    if (running) {
      this.turn ??= newTurn();
      return;
    }
    if (this.turn && (this.toldRunning || this.turn.progressed)) this.endTurn(this.turn);
  }

  private followWindow(record: SessionRecord): void {
    const ownedTurn = this.turn?.spoken || this.windowOnly;
    if (record.type === "tool_call" && ownedTurn && isWindowRun(record)) {
      this.launches.add(record.call_id);
      return;
    }
    if (record.type === "tool_result" && this.launches.delete(record.call_id)) {
      const receipt = windowReceipt(record);
      if (receipt) this.receipts.set(receipt.taskId, receipt);
      return;
    }
    if (!isTaskOutcome(record)) return;
    const outcome = windowOutcome(record);
    if (!outcome) return;
    const receipt = this.receipts.get(outcome.taskId);
    if (!receipt) return;
    outcome.applyTo(receipt);
    // OpenRequests owns the spoken reply (or withdrew it); suppress duplicate reportSession output.
    if (!this.turn?.begun) this.windowOnly = true;
    this.receipts.delete(outcome.taskId);
  }

  private hear(record: UserMessageRecord): void {
    const spoken = record.fromVoice === true;
    if (!spoken) this.tell({ kind: "message", text: record.content.trim() });
    const turn = (this.turn ??= newTurn());
    if (turn.begun) {
      if (spoken) turn.spoken = true;
      return;
    }
    turn.begun = true;
    turn.spoken = spoken;
    if (!spoken) this.tell({ kind: "step", step: { kind: "composing" } });
  }

  private flush(): void {
    if (!this.turn || this.turn.spoken) return;
    for (const step of this.turn.steps.drain()) this.tell({ kind: "step", step });
  }

  private endTurn(turn: FollowedTurn): void {
    this.turn = null;
    const result = turn.steps.answerOrFailure;
    if (!turn.spoken && !this.windowOnly && result) this.tell({ kind: "answer", ...result });
    this.windowOnly = false;
    this.activity(false);
  }

  private activity(running: boolean): void {
    this.toldRunning = running;
    this.tell({ kind: "activity", running });
  }
}

function newTurn(): FollowedTurn {
  return {
    spoken: false,
    begun: false,
    steps: new TurnSteps(),
    progressed: false,
  };
}
