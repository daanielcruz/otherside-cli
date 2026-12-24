export const MAX_ANSWERED_BTW_TURNS = 20;

export type BtwTurnStatus = "pending" | "answered" | "error" | "cancelled";

/** Backoff surfaced while the side question retries an API error. */
export interface BtwTurnRetry {
  attempt: number;
  maxAttempts: number;
  retryAt: number;
  reason: string;
}

export interface BtwTurn {
  id: string;
  question: string;
  response: string | null;
  synthetic: boolean;
  status: BtwTurnStatus;
  error?: string;
  retry?: BtwTurnRetry;
  startedAt: number;
  endedAt?: number;
}

const store: { turns: BtwTurn[] } = { turns: [] };
let seq = 0;
const subscribers = new Set<() => void>();

function makeId(): string {
  seq = (seq + 1) | 0;
  return `btw_${Date.now().toString(36)}_${seq.toString(36)}`;
}

function notify(): void {
  for (const fn of subscribers) fn();
}

export function isRealBtwAnswer(turn: BtwTurn): boolean {
  return turn.status === "answered" && !turn.synthetic && turn.response !== null;
}

function trimAnsweredTurns(turns: BtwTurn[]): BtwTurn[] {
  const answeredCount = turns.filter(isRealBtwAnswer).length;
  if (answeredCount <= MAX_ANSWERED_BTW_TURNS) return turns;
  let toDrop = answeredCount - MAX_ANSWERED_BTW_TURNS;
  return turns.filter((turn) => {
    if (toDrop > 0 && isRealBtwAnswer(turn)) {
      toDrop -= 1;
      return false;
    }
    return true;
  });
}

export function listBtwTurns(): BtwTurn[] {
  return store.turns;
}

export function answeredBtwHistory(): { question: string; response: string }[] {
  const out: { question: string; response: string }[] = [];
  for (const t of store.turns) {
    if (isRealBtwAnswer(t) && t.response !== null) {
      out.push({ question: t.question, response: t.response });
    }
  }
  return out;
}

export function startBtwTurn(question: string): BtwTurn {
  const turn: BtwTurn = {
    id: makeId(),
    question,
    response: null,
    synthetic: false,
    status: "pending",
    startedAt: Date.now(),
  };
  store.turns = [...store.turns.filter(isRealBtwAnswer), turn];
  notify();
  return turn;
}

export function completeBtwTurn(
  id: string,
  patch: { response: string | null; synthetic: boolean; status: BtwTurnStatus; error?: string },
): void {
  const updated = store.turns.map((t) => {
    if (t.id !== id) return t;
    const { retry: _dropped, ...rest } = t;
    return { ...rest, ...patch, endedAt: Date.now() };
  });
  store.turns = trimAnsweredTurns(updated);
  notify();
}

export function setBtwTurnRetry(id: string, retry: BtwTurnRetry): void {
  store.turns = store.turns.map((t) => (t.id === id ? { ...t, retry } : t));
  notify();
}

/**
 * Resolves the turn bare `/btw` should reopen: the pending question if one is
 * running, else the last real answered exchange (dropping trailing failed or
 * synthetic turns so the reopened answer sits on top), else null.
 */
export function reopenBtwTurn(): BtwTurn | null {
  for (let i = store.turns.length - 1; i >= 0; i -= 1) {
    const turn = store.turns[i];
    if (turn?.status === "pending") return turn;
  }
  const lastAnswerIndex = store.turns.findLastIndex(isRealBtwAnswer);
  if (lastAnswerIndex === -1) return null;
  const target = store.turns[lastAnswerIndex];
  if (target === undefined) return null;
  if (lastAnswerIndex < store.turns.length - 1) {
    store.turns = store.turns.slice(0, lastAnswerIndex + 1);
    notify();
  }
  return target;
}

export function clearBtwTurns(keepLast = false): void {
  if (keepLast) {
    const last = store.turns.at(-1);
    store.turns = last ? [last] : [];
  } else {
    store.turns = [];
  }
  notify();
}

export function subscribeBtwTurns(fn: () => void): () => void {
  subscribers.add(fn);
  return () => {
    subscribers.delete(fn);
  };
}
