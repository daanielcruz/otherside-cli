/**
 * Output tokens each session's requests produced in this process: its turns and
 * the checks it ran on them. A reader that wants the spend over a span takes the
 * count at its start and subtracts it later.
 */
const outputTokensBySession = new Map<string, number>();

export function addSessionOutputTokens(sessionId: string, tokens: number): void {
  if (!Number.isFinite(tokens) || tokens <= 0) return;
  outputTokensBySession.set(sessionId, sessionOutputTokens(sessionId) + Math.floor(tokens));
}

export function sessionOutputTokens(sessionId: string): number {
  return outputTokensBySession.get(sessionId) ?? 0;
}

export function _resetSessionOutputTokensForTesting(): void {
  outputTokensBySession.clear();
}
