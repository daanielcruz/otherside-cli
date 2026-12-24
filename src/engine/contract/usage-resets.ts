import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

/** One kind of reset the account holds, in the person's words. */
export interface UsageReset {
  /** The provider's own handle for what would be spent. */
  id: string;
  label: string;
  refills: string;
  left: number;
  expiresAtEpochMs?: number;
  usable: boolean;
  /** Why it cannot be used now, when `usable` is false. */
  note?: string;
}

export interface UsageResetStatus {
  /** Every kind together; 0 means none left. */
  available: number;
  resets: UsageReset[];
  renewsAtEpochMs?: number;
}

export const USAGE_RESET_OUTCOMES = [
  "reset",
  "already_used",
  "not_needed",
  "unavailable",
  "unconfirmed",
  "sign_in",
] as const;

export type UsageResetOutcome = (typeof USAGE_RESET_OUTCOMES)[number];

export interface UsageResetResult {
  outcome: UsageResetOutcome;
  /** One sentence for the person; empty leaves the wording to the caller. */
  message: string;
}

/** A provider that can refill an exhausted limit by spending one of a counted stock of resets. */
export interface UsageResetCapability {
  /** Whether the stored sign-in can ask at all. */
  readonly ready: (credentials: CredentialsBundle | null) => boolean;
  /** What the provider says now; null when it said nothing usable (shown as unknown). */
  readonly status: (input: { atLimit: boolean }) => Promise<UsageResetStatus | null>;
  /** One request. `attempt` is the key that makes a repeat the same attempt. */
  readonly perform: (input: { id: string; attempt: string }) => Promise<UsageResetResult>;
}
