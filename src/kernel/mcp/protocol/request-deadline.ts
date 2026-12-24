export type DeadlineLimit = "total" | "idle";

/** Which limit ran out, and how long it was. */
export interface DeadlineExpiry {
  limit: DeadlineLimit;
  afterMs: number;
}

/** How long one request may wait on its server. */
export interface RequestBudget {
  totalMs: number;
  /** How long the request may go without a sign of life. Null: only the total applies. */
  idleMs: number | null;
  /** The error a request fails with once one of its limits runs out. */
  exhausted(expiry: DeadlineExpiry): Error;
}

type TimerHandle = ReturnType<typeof setTimeout>;

/**
 * One request's budget, counted from when it is sent. Every sign of life the
 * request shows starts its idle wait over; nothing extends the total.
 */
export class RequestDeadline {
  private totalTimer: TimerHandle | null = null;
  private idleTimer: TimerHandle | null = null;
  private onExpire: ((error: Error) => void) | null = null;

  constructor(private readonly budget: RequestBudget) {}

  start(onExpire: (error: Error) => void): void {
    this.onExpire = onExpire;
    const { totalMs } = this.budget;
    this.totalTimer = setTimeout(() => this.expire({ limit: "total", afterMs: totalMs }), totalMs);
    this.touch();
  }

  /** The server is still working on this request. */
  touch(): void {
    const { idleMs } = this.budget;
    if (this.onExpire === null || idleMs === null) return;
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => this.expire({ limit: "idle", afterMs: idleMs }), idleMs);
  }

  clear(): void {
    this.onExpire = null;
    if (this.totalTimer !== null) clearTimeout(this.totalTimer);
    if (this.idleTimer !== null) clearTimeout(this.idleTimer);
    this.totalTimer = null;
    this.idleTimer = null;
  }

  private expire(expiry: DeadlineExpiry): void {
    const onExpire = this.onExpire;
    this.clear();
    onExpire?.(this.budget.exhausted(expiry));
  }
}

/** A budget with one fixed limit, as every request but a tool call has. */
export function fixedBudget(totalMs: number, exhausted: () => Error): RequestBudget {
  return { totalMs, idleMs: null, exhausted };
}

/** What ends one request besides its answer. */
export interface RequestOptions {
  /** The turn that asked: ending it ends the request at once. */
  signal?: AbortSignal | undefined;
  /** Absent: the connection's request timeout applies. */
  deadline?: RequestDeadline | undefined;
}
