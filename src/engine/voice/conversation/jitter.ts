const SEQUENCE_RANGE = 0x1_0000;
const RESYNC_DISTANCE = 1_000;

export interface JitterCounts {
  late: number;
  duplicate: number;
  /** Missing packets handed over as `null`, for concealment. */
  lost: number;
  /** Runs of several missing packets skipped when the held tail is handed over. */
  skipped: number;
}

/** Signed distance from `from` to `to` on the 16-bit RTP sequence circle. */
export function sequenceDistance(from: number, to: number): number {
  const forward = (to - from + SEQUENCE_RANGE) % SEQUENCE_RANGE;
  return forward >= SEQUENCE_RANGE / 2 ? forward - SEQUENCE_RANGE : forward;
}

/**
 * Puts incoming packets back in sequence order before decoding. Playout starts once
 * `startDepth` packets are held (`depth` unless given); a missing packet is given up as lost
 * (`null`, for concealment) once `depth` later packets wait behind it; a packet older than the
 * next one due is late and dropped.
 */
export class JitterBuffer {
  private readonly pending = new Map<number, Uint8Array>();
  private next: number | null = null;
  private started = false;
  private readonly tally: JitterCounts = { late: 0, duplicate: 0, lost: 0, skipped: 0 };
  private _depth: number;

  constructor(
    depth: number,
    readonly startDepth: number = depth,
  ) {
    if (!Number.isInteger(depth) || depth <= 0) throw new Error("jitter depth must be positive");
    if (!Number.isInteger(startDepth) || startDepth <= 0) {
      throw new Error("jitter start depth must be positive");
    }
    this._depth = depth;
  }

  get depth(): number {
    return this._depth;
  }

  setDepth(depth: number): void {
    if (!Number.isInteger(depth) || depth <= 0) throw new Error("jitter depth must be positive");
    this._depth = depth;
  }

  push(sequence: number, payload: Uint8Array): void {
    const position = sequence % SEQUENCE_RANGE;
    if (this.next === null) this.next = position;
    const distance = sequenceDistance(this.next, position);
    if (distance >= RESYNC_DISTANCE) this.resync(position);
    else if (distance < 0 && !this.started) this.next = position;
    else if (distance < 0) {
      this.tally.late += 1;
      return;
    }
    if (this.pending.has(position)) {
      this.tally.duplicate += 1;
      return;
    }
    this.pending.set(position, payload);
  }

  /** The next payload in order, `null` for a lost packet, or `undefined` when none is due yet. */
  pop(): Uint8Array | null | undefined {
    if (this.next === null) return undefined;
    if (!this.started) {
      if (this.pending.size < this.startDepth) return undefined;
      this.started = true;
    }
    const due = this.pending.get(this.next);
    if (due) {
      this.pending.delete(this.next);
      this.advance();
      return due;
    }
    if (this.pending.size < this.depth) return undefined;
    this.tally.lost += 1;
    this.advance();
    return null;
  }

  /**
   * Everything still held, in sequence order, then a fresh start: the tail of a talkspurt that
   * ended behind a lost packet plays now instead of leaking into the next one. A single missing
   * packet between held ones is handed over as `null`, for concealment; a longer gap is skipped.
   */
  drain(): Array<Uint8Array | null> {
    if (this.next === null) return [];
    const origin = this.next;
    const held = [...this.pending.entries()]
      .map(([position, payload]) => ({ offset: sequenceDistance(origin, position), payload }))
      .sort((a, b) => a.offset - b.offset);
    const out: Array<Uint8Array | null> = [];
    let previous = -1;
    for (const { offset, payload } of held) {
      const missing = offset - previous - 1;
      if (missing === 1) {
        this.tally.lost += 1;
        out.push(null);
      } else if (missing > 1) {
        this.tally.skipped += 1;
      }
      out.push(payload);
      previous = offset;
    }
    this.clear();
    return out;
  }

  /**
   * Gives up the missing packet that holds back packets already waiting, as lost (`null`,
   * for concealment), when playout cannot wait for it; `undefined` when nothing is held back.
   */
  giveUpMissing(): null | undefined {
    if (!this.started || this.next === null || this.pending.size === 0) return undefined;
    if (this.pending.has(this.next)) return undefined;
    this.tally.lost += 1;
    this.advance();
    return null;
  }

  /** The payload currently waiting at the next due slot, without removing it. */
  peekDue(): Uint8Array | undefined {
    return this.next === null ? undefined : this.pending.get(this.next);
  }

  /** Whether playout has begun since the last start. */
  isStarted(): boolean {
    return this.started;
  }

  held(): number {
    return this.pending.size;
  }

  counts(): JitterCounts {
    return { ...this.tally };
  }

  clear(): void {
    this.pending.clear();
    this.next = null;
    this.started = false;
  }

  private advance(): void {
    if (this.next !== null) this.next = (this.next + 1) % SEQUENCE_RANGE;
  }

  private resync(position: number): void {
    this.pending.clear();
    this.next = position;
    this.started = false;
  }
}
