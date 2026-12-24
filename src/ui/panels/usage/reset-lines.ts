import type { AccountUsageResets } from "@/engine/session/usage/resets.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { resetExpiryText } from "@/ui/panels/quota/reset-confirm.ts";
import { Color } from "@/ui/theme/theme.ts";

/** The key a provider tab uses to open the reset confirmation. */
export const USE_RESET_KEY = "u";

/**
 * A provider tab's resets under its limits: the count left with the soonest expiry, or
 * none left with when another comes, and why each unusable offer waits. Nothing while
 * the count is unknown.
 */
export function resetLines(resets: AccountUsageResets | undefined, width: number): string[] {
  if (!resets) return [];
  const facts =
    resets.available > 0
      ? [`Resets: ${resets.available} left`, soonestExpiry(resets)]
      : ["Resets: none left", anotherOn(resets.renewsAt)];
  const lines = wrapProse(facts.filter(Boolean).join(" · "), width).map((line) =>
    renderTextWithStyles(line, { color: Color.text }),
  );
  for (const offer of resets.offers) {
    if (offer.usable || !offer.note) continue;
    const label = offer.label.charAt(0).toUpperCase() + offer.label.slice(1);
    for (const line of wrapProse(`${label} · ${offer.note}`, width))
      lines.push(renderTextWithStyles(line, { color: Color.muted }));
  }
  return ["", ...lines];
}

function soonestExpiry({ offers }: AccountUsageResets): string | null {
  const soonest = offers
    .flatMap((offer) => (offer.expiresAt ? [offer.expiresAt] : []))
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const text = resetExpiryText(soonest);
  return text && `Next expires ${text}`;
}

function anotherOn(renewsAt: string | undefined): string | null {
  const text = resetExpiryText(renewsAt);
  return text && `Another on ${text}`;
}

/** The footer with the reset key before its closing hint, when a reset can be used now. */
export function withResetHint(hints: [string, string][], usable: boolean): [string, string][] {
  if (!usable) return hints;
  return [...hints.slice(0, -1), [USE_RESET_KEY, "to use a reset"], ...hints.slice(-1)];
}
