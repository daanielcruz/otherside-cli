import type { AntigravityUsage } from "@/engine/providers/antigravity/usage.ts";
import type { CodexUsage } from "@/engine/providers/codex/usage.ts";
import type { DeepseekBalance } from "@/engine/providers/deepseek/usage.ts";
import { CREDITS_UNIT, type ProviderBalance } from "@/engine/session/usage/balance.ts";

/** The DeepSeek wallet: one entry per currency, the total with what it is made of. */
export function deepseekBalance(data: DeepseekBalance): ProviderBalance {
  return {
    entries: data.rows.map((row) => ({
      label: "Balance",
      amount: row.totalBalance,
      currency: row.currency,
      detail: `Granted ${row.grantedBalance.toFixed(2)} · topped up ${row.toppedUpBalance.toFixed(2)}`,
    })),
    usable: data.isAvailable,
  };
}

/** Codex credits when the account reports a numeric balance; unlimited or absent credits carry no amount. */
export function codexBalance(data: CodexUsage): ProviderBalance | null {
  const credits = data.credits;
  if (!credits?.hasCredits || credits.unlimited || credits.balance === null) return null;
  const amount = Number(credits.balance);
  if (!Number.isFinite(amount)) return null;
  return { entries: [{ label: "Credits", amount, currency: CREDITS_UNIT }], usable: null };
}

/** Google One AI credits, present only when the eligibility reply named them. */
export function antigravityBalance(data: AntigravityUsage): ProviderBalance | null {
  if (typeof data.creditBalance !== "number") return null;
  return {
    entries: [
      { label: "Google One AI credits", amount: data.creditBalance, currency: CREDITS_UNIT },
    ],
    usable: null,
  };
}
