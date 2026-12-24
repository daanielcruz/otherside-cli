import type { Session } from "@/engine/session/index.ts";
import { ApprovalNotice, type ApprovalNoticeClock } from "@/engine/voice/approval-notice.ts";
import {
  WORK_OUTLIVED,
  type WorkDelegate,
  type WorkReply,
  type WorkRequest,
} from "@/engine/voice/conversation/contract.ts";
import { OpenRequests } from "@/engine/voice/open-requests.ts";
import {
  queueSpokenTurnReminder,
  speechBlocks,
  waitingForDecisionNotice,
} from "@/engine/voice/spoken-work.ts";
import { peek as peekPermission } from "@/kernel/channels/permission.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { ProtocolObject } from "./protocol/types.ts";

const READ_POLL_MS = 100;

/** The client's prompt that carries out one request of the voice model. */
export interface VoiceWorkPrompt {
  /** The user's recorded words, for a session model that can listen to them. */
  readonly speech: ContentBlock[];
  /** The prompt ended, however it ended; the voice model is answered from what it recorded. */
  finished(): void;
}

export interface VoiceWorkOptions {
  conversationId: string;
  session: Session;
  notify(method: string, params: ProtocolObject): void;
  /** Whether a prompt handed over by voice runs changed. */
  changed(): void;
  /** Whether a prompt of the session runs now, typed or handed over. */
  sessionRunning(): boolean;
  /** The clock that paces the spoken approval notice. */
  approvalNoticeClock?: ApprovalNoticeClock;
}

interface HandedOver {
  readonly workId: string;
  readonly request: WorkRequest;
  readonly cancel: AbortSignal;
}

/**
 * Work the voice model asks for goes to the client, which runs it as an ordinary prompt of the
 * session. This side never starts a turn: it names the request, follows the prompt that carries
 * it, and answers the voice model from it when the prompt ends.
 */
export class AcpVoiceWork implements WorkDelegate {
  private readonly requests: OpenRequests;
  /** Requests not closed yet, by work id. */
  private readonly handedOver = new Map<string, HandedOver>();
  /** Prompts of this conversation running now, by work id. */
  private readonly running = new Set<string>();
  private reading: ReturnType<typeof setInterval> | null = null;
  private open = 0;
  private readonly approvalNotice: ApprovalNotice;
  /** The voice was told at once of the wait that is open now. */
  private toldWaiting = false;

  constructor(private readonly options: VoiceWorkOptions) {
    const { session } = options;
    this.requests = new OpenRequests(session.records.length);
    this.approvalNotice = new ApprovalNotice(
      () => this.requests.tellOldestSent(waitingForDecisionNotice()),
      options.approvalNoticeClock,
    );
  }

  run(
    request: WorkRequest,
    reply: (answer: WorkReply) => void,
    cancel: AbortSignal,
  ): Promise<void> {
    const work: HandedOver = { workId: uuidv4(), request, cancel };
    const settled = this.requests.hand(request, reply);
    this.handedOver.set(work.workId, work);
    this.follow();
    this.options.notify("_otherside/conversation_work", {
      conversationId: this.options.conversationId,
      workId: work.workId,
      text: request.text,
    });
    cancel.addEventListener("abort", () => this.cancelled(work), { once: true });
    return settled.finally(() => {
      this.handedOver.delete(work.workId);
      this.unfollow();
    });
  }

  /** Whether a prompt the voice model handed over is running now. */
  hasRunningPrompt(): boolean {
    return this.running.size > 0;
  }

  /**
   * A permission or a question opened or closed; `waiting` is whether a handed-over prompt waits
   * on one now. The voice model is told once for each wait: at once for a question, paced by
   * `ApprovalNotice` for an approval.
   */
  waitChanged(waiting: boolean): void {
    const paced = waiting && peekPermission() !== null;
    const toldAtOnce = waiting && !paced;
    if (toldAtOnce && !this.toldWaiting) this.tellWaiting();
    this.toldWaiting = toldAtOnce;
    this.approvalNotice.update(paced);
  }

  /**
   * A prompt carrying `workId` begins on `sessionId` with `text`. Null for work this
   * conversation does not hold: that prompt runs as any other and nothing is answered.
   */
  begin(workId: string, sessionId: string, _text: string): VoiceWorkPrompt | null {
    const { session } = this.options;
    if (sessionId !== session.id || this.running.has(workId)) return null;
    const work = this.handedOver.get(workId);
    if (!work || work.cancel.aborted || this.requests.sent(work.request.id)) return null;
    this.requests.turnEnded(session.records);
    this.requests.submitted(work.request.id);
    queueSpokenTurnReminder(session.id);
    this.running.add(workId);
    this.options.changed();
    return {
      speech: speechBlocks(work.request),
      finished: () => this.finish(workId),
    };
  }

  /** The conversation ended: nothing more is followed. */
  dispose(): void {
    this.approvalNotice.update(false);
    if (this.reading !== null) clearInterval(this.reading);
    this.reading = null;
  }

  private tellWaiting(): void {
    const notice = waitingForDecisionNotice();
    for (const { request } of this.handedOver.values()) {
      if (this.requests.sent(request.id)) this.requests.tell(request.id, notice);
    }
  }

  private finish(workId: string): void {
    if (!this.running.delete(workId)) return;
    this.requests.turnEnded(this.options.session.records);
    this.options.changed();
  }

  private cancelled(work: HandedOver): void {
    const requestId = work.request.id;
    if (work.cancel.reason === WORK_OUTLIVED) {
      // The conversation ended; the client may still run the request, now an ordinary prompt.
      this.requests.outlive(requestId);
      return;
    }
    if (!this.requests.sent(requestId) || this.running.has(work.workId)) {
      this.options.notify("_otherside/conversation_work_cancel", {
        conversationId: this.options.conversationId,
        workId: work.workId,
      });
    }
    this.requests.withdraw(requestId);
  }

  private read(): void {
    this.requests.read(this.options.session.records, this.options.sessionRunning());
  }

  private follow(): void {
    this.open += 1;
    this.reading ??= setInterval(() => this.read(), READ_POLL_MS);
  }

  private unfollow(): void {
    this.open -= 1;
    if (this.open > 0 || this.reading === null) return;
    clearInterval(this.reading);
    this.reading = null;
  }
}
