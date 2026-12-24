const ADJACENT_UTTERANCE_WINDOW_MS = 8_000;
const MIN_ADJACENT_WORDS = 2;
const MIN_ADJACENT_NORMALIZED_CHARS = 10;

/** A kept line of a call, as far as which utterance it closes goes. */
export interface UtteranceLine {
  readonly speaker: string;
  readonly text?: string | undefined;
  readonly at?: string | number | undefined;
  /** The turn a line closes, as the provider names it; set on user lines. */
  readonly turnId?: string | undefined;
}

function normalizeUtteranceText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function timestampMs(value: string | number | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Whether `later` closes again the utterance `earlier` closed. A provider can reopen a user
 * turn the user went on speaking in and send a second, fuller final for it under the same
 * turn id; that final's words replace the earlier line's instead of adding a line.
 */
export function closesSameUtterance(
  earlier: UtteranceLine | undefined,
  later: UtteranceLine,
): boolean {
  return (
    later.speaker === "user" &&
    later.turnId !== undefined &&
    earlier?.speaker === "user" &&
    earlier.turnId === later.turnId
  );
}

/**
 * Whether `later` is a strict word-boundary extension of the immediately preceding user line
 * within 8 seconds, for providers that assign a new turn id to a cumulative transcript.
 */
export function extendsAdjacentUserUtterance(
  earlier: UtteranceLine | undefined,
  later: UtteranceLine,
): boolean {
  if (earlier?.speaker !== "user" || later.speaker !== "user") return false;
  if (earlier.text === undefined || later.text === undefined) return false;
  const earlierAt = timestampMs(earlier.at);
  const laterAt = timestampMs(later.at);
  if (earlierAt === null || laterAt === null) return false;
  const elapsed = laterAt - earlierAt;
  if (elapsed < 0 || elapsed > ADJACENT_UTTERANCE_WINDOW_MS) return false;
  const before = normalizeUtteranceText(earlier.text);
  const after = normalizeUtteranceText(later.text);
  if (before.length < MIN_ADJACENT_NORMALIZED_CHARS) return false;
  if (before.split(" ").length < MIN_ADJACENT_WORDS) return false;
  return after.startsWith(`${before} `);
}

/** Where in `lines` the finished `line` replaces the words: matching turn id, adjacent extension, or -1. */
export function revisedLineIndex(lines: readonly UtteranceLine[], line: UtteranceLine): number {
  const latest = lines.findLastIndex((kept) => kept.speaker === "user");
  if (closesSameUtterance(lines[latest], line)) return latest;
  if (lines.length > 0 && extendsAdjacentUserUtterance(lines.at(-1), line)) {
    return lines.length - 1;
  }
  return -1;
}
