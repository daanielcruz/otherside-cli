/** How long an approval must stay unanswered before the voice is told of it. */
export const APPROVAL_NOTICE_DELAY_MS = 4_000;
/** The shortest time between two spoken approval notices of a call. */
export const APPROVAL_NOTICE_COOLDOWN_MS = 20_000;

export interface ApprovalNoticeClock {
  now(): number;
  /** Runs `run` once after `delayMs`; the returned function cancels it. */
  schedule(delayMs: number, run: () => void): () => void;
}

const SYSTEM_CLOCK: ApprovalNoticeClock = {
  now: () => performance.now(),
  schedule: (delayMs, run) => {
    const timer = setTimeout(run, delayMs);
    return () => clearTimeout(timer);
  },
};

/**
 * Decides when a call's voice hears that an approval waits on screen. A wait is the whole time
 * the approval queue is not empty, however many approvals pass through it. The voice is told at
 * most once per wait, only when the wait outlasts the delay, and never sooner than the cooldown
 * after the previous notice: a wait that opens inside the cooldown is told when the cooldown
 * ends, if it is still open then. The end of a wait is never told.
 */
export class ApprovalNotice {
  private waiting = false;
  private waitNumber = 0;
  private cancelScheduled: (() => void) | null = null;
  private toldAt: number | null = null;

  /** `tell` sends the notice and returns whether anything was there to hear it. */
  constructor(
    private readonly tell: () => boolean,
    private readonly clock: ApprovalNoticeClock = SYSTEM_CLOCK,
  ) {}

  /** The approval queue changed: `waiting` is whether an approval is open now. */
  update(waiting: boolean): void {
    if (waiting === this.waiting) return;
    this.waiting = waiting;
    this.waitNumber += 1;
    this.cancelScheduled?.();
    this.cancelScheduled = null;
    if (!waiting) return;

    const waitNumber = this.waitNumber;
    this.cancelScheduled = this.clock.schedule(this.delayBeforeTelling(), () => {
      if (waitNumber !== this.waitNumber) return;
      this.cancelScheduled = null;
      if (this.tell()) this.toldAt = this.clock.now();
    });
  }

  private delayBeforeTelling(): number {
    if (this.toldAt === null) return APPROVAL_NOTICE_DELAY_MS;
    const cooldownLeft = this.toldAt + APPROVAL_NOTICE_COOLDOWN_MS - this.clock.now();
    return Math.max(APPROVAL_NOTICE_DELAY_MS, cooldownLeft);
  }
}
