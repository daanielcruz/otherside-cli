// Reservations belong to one dispatcher across its asynchronous preflight.
// Running turns own a generation; abort invalidates both kinds of ownership.

type TurnGuardState = "idle" | "dispatching" | "running";

export interface TurnReservation {
  readonly generation: number;
}

export class TurnGuard {
  private state: TurnGuardState = "idle";
  private gen = 0;
  private reservation: TurnReservation | null = null;
  private heldWork: (() => Promise<void>)[] = [];

  reserve(): TurnReservation | null {
    if (this.state !== "idle") return null;
    this.state = "dispatching";
    this.reservation = Object.freeze({ generation: this.gen });
    return this.reservation;
  }

  owns(reservation: TurnReservation): boolean {
    return (
      this.state === "dispatching" &&
      this.reservation === reservation &&
      reservation.generation === this.gen
    );
  }

  cancelReservation(reservation: TurnReservation): void {
    if (!this.owns(reservation)) return;
    this.reservation = null;
    this.state = "idle";
  }

  claim(reservation?: TurnReservation): TurnReservation | null {
    if (reservation) return this.owns(reservation) ? reservation : null;
    return this.reserve();
  }

  begin(reservation?: TurnReservation): number | null {
    if (reservation ? !this.owns(reservation) : this.state !== "idle") return null;
    this.reservation = null;
    this.state = "running";
    this.gen += 1;
    return this.gen;
  }

  // End a turn, only if `generation` is still the live one. Returns true when the
  // caller owns the live turn and should run its cleanup/resume; false when the
  // turn was aborted or superseded (stale finally → no resume). Either way, once
  // no turn is running, the work held for the turn's end runs.
  settle(generation: number): boolean {
    const owned = this.state === "running" && this.gen === generation;
    if (owned) this.state = "idle";
    this.releaseHeldWork();
    return owned;
  }

  // Conversation edits wait for the running turn to settle: a request in flight
  // must never see the history it already delivered change under it.
  afterTurn(work: () => Promise<void>): Promise<void> {
    if (this.state !== "running") return work();
    this.heldWork.push(work);
    return Promise.resolve();
  }

  // Held work has no caller left to report a failure to.
  private releaseHeldWork(): void {
    if (this.state === "running") return;
    const held = this.heldWork;
    this.heldWork = [];
    for (const work of held) void work().catch(() => {});
  }

  // Force the guard to idle and bump the generation so a running turn's later
  // `settle(generation)` returns false. Used on user cancel and transcript clear.
  // No-op when already idle (no spurious generation bump). Held work stays held:
  // the cancelled turn still closes its interrupted tool calls, and the held
  // edits belong after them, so its own settle releases them.
  abort(): void {
    if (this.state === "idle") return;
    this.reservation = null;
    this.state = "idle";
    this.gen += 1;
  }

  // Active for BOTH a pending dispatch (dispatching) and a live turn (running), so
  // cancel/clear logic treats a reserved-but-not-yet-started turn as live.
  get active(): boolean {
    return this.state !== "idle";
  }

  get runningGeneration(): number | null {
    return this.state === "running" ? this.gen : null;
  }

  get generation(): number {
    return this.gen;
  }
}
