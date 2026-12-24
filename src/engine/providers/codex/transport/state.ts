export type CodexTransport = "ws" | "http";

export interface CodexTurnStateRecord {
  turnId: string;
  value: string;
  accountId?: string | undefined;
}

export interface CodexSessionState {
  conversationId: string;
  threadId: string;
  windowGeneration: number;
  transport: CodexTransport;
  fallbackReason: string | null;
  encryptedReasoningRejected: boolean;
  prewarmed?: boolean;
  wsStreamFailures?: number;
  turnState?: CodexTurnStateRecord | undefined;
}

const STATE = new Map<string, CodexSessionState>();

export function getSessionState(sessionId: string): CodexSessionState {
  let s = STATE.get(sessionId);
  if (!s) {
    s = {
      conversationId: sessionId,
      threadId: sessionId,
      windowGeneration: 0,
      transport: "ws",
      fallbackReason: null,
      encryptedReasoningRejected: false,
    };
    STATE.set(sessionId, s);
  }
  return s;
}

export function forceHttpFallback(sessionId: string, reason: string): boolean {
  const s = getSessionState(sessionId);
  if (s.transport === "http") return false;
  s.transport = "http";
  s.fallbackReason = reason;
  return true;
}

export function getTransport(sessionId: string): CodexTransport {
  return STATE.get(sessionId)?.transport ?? "ws";
}

export function advanceWindow(sessionId: string): number {
  const state = getSessionState(sessionId);
  state.windowGeneration += 1;
  state.turnState = undefined;
  return state.windowGeneration;
}

/**
 * Sticky routing token for the active turn (`x-codex-turn-state`).
 * Captured once per turn from `response.metadata` or response headers, replayed
 * on subsequent requests in the same turn, and cleared when the turn or account
 * changes.
 */
export function getTurnState(
  sessionId: string,
  turnId: string | undefined,
  accountId?: string | undefined,
): string | undefined {
  if (!turnId) return undefined;
  const s = getSessionState(sessionId);
  if (!s.turnState) return undefined;
  if (
    s.turnState.turnId !== turnId ||
    (accountId !== undefined &&
      s.turnState.accountId !== undefined &&
      s.turnState.accountId !== accountId)
  ) {
    s.turnState = undefined;
    return undefined;
  }
  return s.turnState.value;
}

export function setTurnState(
  sessionId: string,
  turnId: string | undefined,
  value: string,
  accountId?: string | undefined,
): void {
  if (!turnId || !value) return;
  const s = getSessionState(sessionId);
  if (
    s.turnState &&
    (s.turnState.turnId !== turnId ||
      (accountId !== undefined &&
        s.turnState.accountId !== undefined &&
        s.turnState.accountId !== accountId))
  ) {
    s.turnState = undefined;
  }
  if (!s.turnState) {
    s.turnState = { turnId, value, ...(accountId !== undefined ? { accountId } : {}) };
  }
}

/**
 * Records that the endpoint rejected a replayed reasoning `encrypted_content`
 * blob for this session. The blob is bound to the reasoning chain/credential
 * that produced it, so a provider detour (e.g. anthropic → codex) invalidates
 * it. Returns true the first time so the caller retries once without the blobs;
 * false if already recorded, so a still-failing turn does not retry forever.
 */
export function markEncryptedReasoningRejected(sessionId: string): boolean {
  const s = getSessionState(sessionId);
  if (s.encryptedReasoningRejected) return false;
  s.encryptedReasoningRejected = true;
  return true;
}

export function isEncryptedReasoningRejected(sessionId: string): boolean {
  return STATE.get(sessionId)?.encryptedReasoningRejected ?? false;
}

export function clearSessionState(sessionId: string): void {
  STATE.delete(sessionId);
}

export function snapshotForTest(sessionId: string): CodexSessionState | undefined {
  return STATE.get(sessionId);
}

export function incrementWsStreamFailures(sessionId: string): number {
  const s = getSessionState(sessionId);
  s.wsStreamFailures = (s.wsStreamFailures ?? 0) + 1;
  return s.wsStreamFailures;
}

export function resetWsStreamFailures(sessionId: string): void {
  const s = getSessionState(sessionId);
  s.wsStreamFailures = 0;
}
