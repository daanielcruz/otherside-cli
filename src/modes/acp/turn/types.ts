import type { QuotaStop, SignInStop } from "./quota-stop.ts";

/** The `_meta` key of a cancelled turn's stop that says what the turn was waiting for. */
export const INTERRUPTED_WAIT_META = "otherside/interruptedWait";

export interface TurnResult {
  stopReason: string;
  usage: {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cachedReadTokens: number;
    cachedWriteTokens: number;
    thoughtTokens: number;
  };
  error?: { code: number; message: string; data?: QuotaStop | SignInStop };
  _meta?: { [INTERRUPTED_WAIT_META]: string };
}
