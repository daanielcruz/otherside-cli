/** A rise wider than this is a new reading, not streamed output, and is shown at once. */
export const EASED_RISE_LIMIT = 500;
export const EASE_STEP_MS = 50;

function easeStep(gap: number): number {
  if (gap < 70) return 3;
  if (gap < 200) return Math.max(8, Math.ceil(gap * 0.15));
  return 50;
}

/**
 * The token figure on the working row. Small rises count up one step per
 * elapsed interval, however often the row repaints; a fall, a wide rise, or
 * another thread on screen shows the figure as it is, so the row never moves
 * while the figure itself stands still for longer than one short rise takes.
 */
export class LiveTokenFigure {
  private shown = 0;
  private steppedAt = 0;
  private thread: string | null | undefined;

  read(target: number, thread: string | null, now: number): number {
    const gap = target - this.shown;
    if (thread !== this.thread || gap <= 0 || gap > EASED_RISE_LIMIT) {
      this.thread = thread;
      this.shown = target;
      this.steppedAt = now;
      return target;
    }
    const steps = Math.floor((now - this.steppedAt) / EASE_STEP_MS);
    this.steppedAt += steps * EASE_STEP_MS;
    for (let step = 0; step < steps && this.shown < target; step++) {
      this.shown = Math.min(this.shown + easeStep(target - this.shown), target);
    }
    return this.shown;
  }

  /** Forget the thread, so the next reading is shown as it is. */
  reset(): void {
    this.thread = undefined;
    this.shown = 0;
  }
}
