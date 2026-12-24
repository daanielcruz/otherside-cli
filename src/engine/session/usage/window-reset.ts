/**
 * True once a quota window's reset time has passed. A utilization observed
 * before the reset no longer describes the window, so no surface may present it
 * as current usage.
 */
export function hasQuotaWindowReset(resetsAt: string | null, nowEpochMs = Date.now()): boolean {
  if (!resetsAt) return false;
  const resetEpochMs = Date.parse(resetsAt);
  return !Number.isNaN(resetEpochMs) && resetEpochMs <= nowEpochMs;
}
