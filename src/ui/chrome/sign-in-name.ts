import {
  REMOVED_SIGN_IN_LABEL,
  type SessionSignInDetail,
} from "@/engine/accounts/session-sign-in.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { canRenderSubscriptDigits } from "@/terminal-runtime/terminal/glyph-support.js";

const SUBSCRIPT_DIGITS = "₀₁₂₃₄₅₆₇₈₉";
export const UNAVAILABLE_SIGN_IN_LABEL = "Unavailable sign-in";

/** Only a provider, a position, or a fixed status belongs on screen — never a free-form label. */
export function providerBadge(provider: ProviderId, signIn?: SessionSignInDetail | null): string {
  const name = providerSignInName(provider, signIn?.number ?? null);
  if (signIn?.number !== null) return `[${name}]`;
  const reason =
    signIn.label === REMOVED_SIGN_IN_LABEL ? REMOVED_SIGN_IN_LABEL : UNAVAILABLE_SIGN_IN_LABEL;
  return `[${name} · ${reason}]`;
}

/**
 * A provider as one of its sign-ins: the standard sign-in is the provider's name
 * alone, an extra one carries its number as a subscript (a plain digit after a
 * space where the terminal cannot draw subscripts).
 */
export function providerSignInName(
  provider: ProviderId,
  number: number | null,
  subscripts = canRenderSubscriptDigits(),
): string {
  const name = providerDisplayName(provider);
  if (number === null) return name;
  if (!subscripts) return `${name} ${number}`;
  return `${name}${[...String(number)].map((digit) => SUBSCRIPT_DIGITS[Number(digit)]).join("")}`;
}
