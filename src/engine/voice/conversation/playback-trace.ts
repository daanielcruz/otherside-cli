import { OPUS_FRAME_SAMPLES } from "./format.ts";
import { sequenceDistance } from "./jitter.ts";

/** Entries a trace keeps per list; later ones are only counted. */
export const TRACE_LIST_LIMIT = 200;
const QUEUE_BIN_MILLISECONDS = 10;
const TIMESTAMP_RANGE = 0x1_0000_0000;
const PAYLOAD_BUCKET_BOUNDS = [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512];

/** A list that keeps its first entries and counts the rest, so a long call stays bounded. */
export class Capped<Entry> {
  private readonly kept: Entry[] = [];
  private total = 0;

  constructor(private readonly limit = TRACE_LIST_LIMIT) {}

  add(entry: Entry): void {
    this.total += 1;
    if (this.kept.length < this.limit) this.kept.push(entry);
  }

  summary(): CappedList<Entry> {
    return { count: this.total, entries: [...this.kept], omitted: this.total - this.kept.length };
  }
}

export interface CappedList<Entry> {
  count: number;
  entries: Entry[];
  /** Entries counted but not kept. */
  omitted: number;
}

export interface DistributionSummary {
  count: number;
  min: number;
  median: number;
  max: number;
}

/** Exact counts per value, so min, median and max need no list of every sample. */
class Distribution {
  private readonly counts = new Map<number, number>();
  private total = 0;

  add(value: number): void {
    this.counts.set(value, (this.counts.get(value) ?? 0) + 1);
    this.total += 1;
  }

  summary(): DistributionSummary | null {
    if (this.total === 0) return null;
    const values = [...this.counts.keys()].sort((a, b) => a - b);
    const middle = Math.ceil(this.total / 2);
    let seen = 0;
    let median = values[0] ?? 0;
    for (const value of values) {
      seen += this.counts.get(value) ?? 0;
      if (seen >= middle) {
        median = value;
        break;
      }
    }
    return { count: this.total, min: values[0] ?? 0, median, max: values.at(-1) ?? 0 };
  }

  /** Counts under `<=bound` labels for each bound, `>last` beyond them; empty buckets left out. */
  buckets(bounds: number[]): Record<string, number> {
    const result: Record<string, number> = {};
    for (const [value, count] of this.counts) {
      const bound = bounds.find((limit) => value <= limit);
      const label = bound === undefined ? `>${bounds.at(-1)}` : `<=${bound}`;
      result[label] = (result[label] ?? 0) + count;
    }
    return result;
  }
}

/** Maps the call's clock to wall-clock time, so events line up with a recording. */
export class CallClock {
  private readonly origin: number;
  private readonly wallOrigin: number;

  constructor(
    private readonly read: () => number,
    wallNow: () => number = Date.now,
  ) {
    this.origin = read();
    this.wallOrigin = wallNow();
  }

  now(): number {
    return this.read();
  }

  /** The call's start as wall-clock time. */
  get startedAt(): string {
    return new Date(this.wallOrigin).toISOString();
  }

  /** Milliseconds from the call's start to `at`, or to now. */
  elapsed(at: number = this.now()): number {
    return at - this.origin;
  }

  iso(at: number): string {
    return new Date(this.wallOrigin + (at - this.origin)).toISOString();
  }
}

type PacketPlace =
  | { order: "first" }
  | { order: "behind" }
  | { order: "next"; missing: number; timestampJumpFrames: number | null };

/** Where each incoming packet stands against the newest one so far, across a whole call. */
export class PacketOrder {
  private newest: { sequence: number; timestamp: number | undefined } | null = null;

  observe(sequence: number, timestamp: number | undefined): PacketPlace {
    const position = sequence & 0xffff;
    if (this.newest === null) {
      this.newest = { sequence: position, timestamp };
      return { order: "first" };
    }
    const distance = sequenceDistance(this.newest.sequence, position);
    if (distance <= 0) return { order: "behind" };
    const expected = (this.newest.timestamp ?? 0) + distance * OPUS_FRAME_SAMPLES;
    const jump =
      timestamp === undefined || this.newest.timestamp === undefined
        ? 0
        : signedTimestampDistance(expected, timestamp);
    this.newest = { sequence: position, timestamp };
    return {
      order: "next",
      missing: distance - 1,
      timestampJumpFrames:
        Math.abs(jump) > OPUS_FRAME_SAMPLES
          ? Math.round((jump / OPUS_FRAME_SAMPLES) * 10) / 10
          : null,
    };
  }
}

function signedTimestampDistance(from: number, to: number): number {
  const forward = (((to - from) % TIMESTAMP_RANGE) + TIMESTAMP_RANGE) % TIMESTAMP_RANGE;
  return forward >= TIMESTAMP_RANGE / 2 ? forward - TIMESTAMP_RANGE : forward;
}

/** What one packet turned into when its turn came: audio, a concealed gap, or nothing. */
export type DecodeOutcome = "audio" | "concealed" | "short";

interface ShortRun {
  atMs: number;
  packets: number;
  /** Where the first normal packet after the run played; null when the reply ended first. */
  resumedAtMs: number | null;
}

/** One reply's playout in detail, positions in milliseconds from its first packet. */
export interface ReplyPlaybackDetail {
  /** Wall-clock time of the reply's first packet and of its end. */
  startedAt: string;
  endedAt: string;
  /** Milliseconds from the call's start to the reply's first packet. */
  startOffsetMs: number;
  durationMs: number;
  /** Payload lengths of every incoming packet. */
  payloadBytes:
    | (DistributionSummary & { belowMinimum: number; histogram: Record<string, number> })
    | null;
  /** Packets arriving after a jump in sequence numbers, with how many were skipped. */
  sequenceGaps: CappedList<{ atMs: number; missing: number }>;
  /** Packets arriving behind the newest one: late or duplicated. */
  outOfOrder: CappedList<number>;
  /** Timestamps that moved more than one frame from what the sequence number implies. */
  timestampJumps: CappedList<{ atMs: number; frames: number }>;
  /** Frames the decoder was asked to conceal. */
  concealed: CappedList<number>;
  shortPackets: { count: number; runs: CappedList<ShortRun> };
  /** Where the first and the last samples of the reply were given to the speaker. */
  firstSampleAtMs: number | null;
  lastSampleAtMs: number | null;
  /** Stretches where the speaker's queue was empty and the reply went on afterwards. */
  dryPeriods: CappedList<{ atMs: number; durationMs: number }>;
  queueMs: DistributionSummary | null;
  /** The longest time between two checks of the playout on the main thread. */
  tickGap: { longestMs: number; atMs: number } | null;
}

/** Collects one reply's detail as it plays; costs nothing for a conversation that has none. */
export class ReplyTrace {
  private readonly payloads = new Distribution();
  private belowMinimum = 0;
  private readonly sequenceGaps = new Capped<{ atMs: number; missing: number }>();
  private readonly outOfOrder = new Capped<number>();
  private readonly timestampJumps = new Capped<{ atMs: number; frames: number }>();
  private readonly concealed = new Capped<number>();
  private shortCount = 0;
  private shortRun: ShortRun | null = null;
  private readonly shortRuns = new Capped<ShortRun>();
  private readonly dryPeriods = new Capped<{ atMs: number; durationMs: number }>();
  private dryFrom: number | null = null;
  private readonly queue = new Distribution();
  private lastTick: number;
  private lastChecked: number | null = null;
  private drainsAt = 0;
  private firstSampleAtMs: number | null = null;
  private lastSampleAtMs: number | null = null;
  private longestGap: { longestMs: number; atMs: number } | null = null;

  constructor(
    private readonly clock: CallClock,
    private readonly order: PacketOrder,
    private readonly startedAt: number,
    private readonly minimumPayloadBytes: number,
  ) {
    this.lastTick = startedAt;
    this.drainsAt = startedAt;
  }

  packet(sequence: number, timestamp: number | undefined, payloadBytes: number): void {
    this.payloads.add(payloadBytes);
    if (payloadBytes < this.minimumPayloadBytes) this.belowMinimum += 1;
    const place = this.order.observe(sequence, timestamp);
    if (place.order === "first") return;
    const atMs = this.position();
    if (place.order === "behind") {
      this.outOfOrder.add(atMs);
      return;
    }
    if (place.missing > 0) this.sequenceGaps.add({ atMs, missing: place.missing });
    if (place.timestampJumpFrames !== null) {
      this.timestampJumps.add({ atMs, frames: place.timestampJumpFrames });
    }
  }

  /** Records a PCM16 chunk size without touching RTP ordering or Opus minimum-size checks. */
  pcmChunk(payloadBytes: number): void {
    this.payloads.add(payloadBytes);
  }

  decoded(outcome: DecodeOutcome): void {
    const atMs = this.position();
    if (outcome === "concealed") {
      this.concealed.add(atMs);
    } else if (outcome === "short") {
      this.shortCount += 1;
      if (this.shortRun) this.shortRun.packets += 1;
      else this.shortRun = { atMs, packets: 1, resumedAtMs: null };
    } else if (this.shortRun) {
      this.shortRuns.add({ ...this.shortRun, resumedAtMs: atMs });
      this.shortRun = null;
    }
  }

  /** One check of the playout on the main thread. */
  tick(): void {
    const at = this.clock.now();
    const gap = at - this.lastTick;
    if (gap > (this.longestGap?.longestMs ?? 0)) {
      this.longestGap = { longestMs: round(gap), atMs: round(this.lastTick - this.startedAt) };
    }
    this.lastTick = at;
  }

  /**
   * The speaker's queue as one check found it. A dry stretch starts where the queue is
   * projected to have emptied from what was written, never before the previous check.
   */
  queued(milliseconds: number): void {
    const at = this.clock.now();
    this.queue.add(Math.round(milliseconds / QUEUE_BIN_MILLISECONDS) * QUEUE_BIN_MILLISECONDS);
    if (milliseconds === 0 && this.dryFrom === null) {
      this.dryFrom = Math.min(at, Math.max(this.drainsAt, this.lastChecked ?? this.startedAt));
    }
    this.lastChecked = at;
    this.drainsAt = at + milliseconds;
  }

  /** `milliseconds` of audio reached the speaker's queue: a dry stretch, if open, ends here. */
  written(milliseconds: number): void {
    const at = this.clock.now();
    this.firstSampleAtMs ??= this.position();
    this.lastSampleAtMs = this.position();
    this.drainsAt = Math.max(this.drainsAt, at) + milliseconds;
    if (this.dryFrom === null) return;
    this.dryPeriods.add({
      atMs: round(this.dryFrom - this.startedAt),
      durationMs: round(at - this.dryFrom),
    });
    this.dryFrom = null;
  }

  finish(): ReplyPlaybackDetail {
    const endedAt = this.clock.now();
    if (this.shortRun) this.shortRuns.add(this.shortRun);
    const payloads = this.payloads.summary();
    const queue = this.queue.summary();
    return {
      startedAt: this.clock.iso(this.startedAt),
      endedAt: this.clock.iso(endedAt),
      startOffsetMs: round(this.clock.elapsed(this.startedAt)),
      durationMs: round(endedAt - this.startedAt),
      payloadBytes: payloads && {
        ...payloads,
        belowMinimum: this.belowMinimum,
        histogram: this.payloads.buckets(PAYLOAD_BUCKET_BOUNDS),
      },
      sequenceGaps: this.sequenceGaps.summary(),
      outOfOrder: this.outOfOrder.summary(),
      timestampJumps: this.timestampJumps.summary(),
      concealed: this.concealed.summary(),
      shortPackets: { count: this.shortCount, runs: this.shortRuns.summary() },
      firstSampleAtMs: this.firstSampleAtMs,
      lastSampleAtMs: this.lastSampleAtMs,
      dryPeriods: this.dryPeriods.summary(),
      queueMs: queue,
      tickGap: this.longestGap,
    };
  }

  private position(): number {
    return round(this.clock.now() - this.startedAt);
  }
}

function round(milliseconds: number): number {
  return Math.round(milliseconds * 10) / 10;
}
