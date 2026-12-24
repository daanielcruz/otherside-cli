/**
 * Money-like facts a provider's usage read reports: a wallet balance or a credit
 * count. A provider whose read carries none has no balance at all, never an empty
 * or zero one.
 */
export interface UsageBalanceEntry {
  label: string;
  amount: number;
  /** An ISO 4217 code for money, or `credits` for a provider's own credit unit. */
  currency: string;
  detail?: string;
}

export interface ProviderBalance {
  /** Empty when the read succeeded and reported no entry the agent could read. */
  entries: UsageBalanceEntry[];
  /** Whether the provider says the account can still be used; null when it does not say. */
  usable: boolean | null;
}

export const CREDITS_UNIT = "credits";
