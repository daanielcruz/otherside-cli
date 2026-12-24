import type { SpokenHistoryLine } from "@/engine/voice/conversation-history.ts";

/** Who wrote or said an entry, as the service names it: the voice is `voice`, the session `agent`. */
export type WrittenBy = "user" | "agent" | "voice";

/** One earlier line of the session, ready to be told to a call that opens. */
export interface EarlierWritten {
  id: string;
  by: WrittenBy;
  text: string;
  /** The text was cut at the limit. */
  cut: boolean;
  /** Said aloud on an earlier call, by the user. */
  spoken: boolean;
  at?: number;
  /** The typed request a session answer belongs to. */
  answers?: string;
}

export interface EarlierSelection {
  /** How many entries the call takes. */
  limit: number;
  /** Whether the call takes what earlier calls said aloud. */
  takesTalk: boolean;
}

export const WRITTEN_TEXT_LIMIT = 2_000;

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const HAS_EARLIER_CONTENT = /[\p{L}\p{N}\p{So}]/u;

export function replaceLoneSurrogates(text: string): string {
  return text.replace(LONE_SURROGATE, "\uFFFD");
}

export function clipCodePoints(text: string, limit: number): { text: string; cut: boolean } {
  const clean = replaceLoneSurrogates(text);
  if (clean.length <= limit) return { text: clean, cut: false };
  let count = 0;
  let index = 0;
  while (index < clean.length && count < limit) {
    const code = clean.codePointAt(index);
    index += code !== undefined && code > 0xffff ? 2 : 1;
    count += 1;
  }
  return { text: clean.slice(0, index), cut: index < clean.length };
}

/**
 * The session's history a call is told when it opens, oldest first. Nothing from before the
 * last compaction and nothing a call handed over is told; talk only to a call that takes it.
 * When talk is among them, the newest typed request and its answer, every answer written
 * after it and the newest answer go first; the newest entries fill the rest up to the limit.
 */
export function selectEarlierWritten(
  history: ReadonlyArray<SpokenHistoryLine>,
  selection: EarlierSelection,
): EarlierWritten[] {
  if (selection.limit <= 0) return [];
  const eligible = earlierEntries(history).filter(
    (entry) => (selection.takesTalk || !isTalk(entry)) && HAS_EARLIER_CONTENT.test(entry.text),
  );
  const newestFirst = [...eligible].reverse();
  const selected = new Set<EarlierWritten>();
  const take = (entry: EarlierWritten | undefined): void => {
    if (entry && selected.size < selection.limit) selected.add(entry);
  };
  if (eligible.some(isTalk)) {
    const request = newestFirst.find((entry) => entry.by === "user" && !entry.spoken);
    const answers = newestFirst.filter((entry) => entry.by === "agent");
    for (const entry of newestFirst) {
      if (entry === request) break;
      if (entry.by === "agent") take(entry);
    }
    if (request) {
      take(request);
      take(answers.find((entry) => entry.answers === request.id));
    }
    take(answers[0]);
  }
  for (const entry of newestFirst) take(entry);
  return eligible.filter((entry) => selected.has(entry));
}

function isTalk(entry: EarlierWritten): boolean {
  return entry.by === "voice" || entry.spoken;
}

function earlierEntries(history: ReadonlyArray<SpokenHistoryLine>): EarlierWritten[] {
  const entries: EarlierWritten[] = [];
  let request: string | undefined;
  history.forEach((line, index) => {
    if (line.beforeCompaction || line.handedOver) return;
    const id = `earlier-${index + 1}`;
    const spoken = line.spoken === true;
    const by = writtenBy(line);
    if (by === "user" && !spoken) request = id;
    const { text, cut } = clipCodePoints(line.text, WRITTEN_TEXT_LIMIT);
    const at = typeof line.at === "number" && Number.isFinite(line.at) ? line.at : undefined;
    entries.push({
      id,
      by,
      text,
      cut,
      spoken: by === "user" && spoken,
      ...(at !== undefined ? { at } : {}),
      ...(by === "agent" && request !== undefined ? { answers: request } : {}),
    });
  });
  return entries;
}

function writtenBy(line: SpokenHistoryLine): WrittenBy {
  if (line.speaker === "user") return "user";
  return line.spoken ? "voice" : "agent";
}
