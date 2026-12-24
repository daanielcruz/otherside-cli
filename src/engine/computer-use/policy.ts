import { findSecrets } from "@/kernel/std/secrets/index.ts";
export interface WindowPolicy {
  rule: "deny" | "ask" | null;
}
const protectedContent =
  /password|passcode|passkey|recovery (?:code|key|phrase)|private key|access token|secret|credential|one.time (?:code|password)|two.factor|authentication|senha|credencial|autentica|\b(?:cvv|otp|2fa|pin)\b/iu;
const protectedValue = /(?:\d[ -]?){13,19}|(?:sk-|ghp_|AKIA)[\w-]{12,}/iu;
export const assessmentMs = 8000;
export class AssessmentUnavailable extends Error {}

function normalize(text: string) {
  return text.normalize("NFKD").replace(/[\p{Mn}\p{Cf}]/gu, "");
}
function protectedText(text: string, source: "constraint" | "window") {
  const normalized = normalize(text);
  const label = protectedContent.test(normalized);
  if (label && (source === "window" || /[:=]\s*\S/u.test(normalized))) return true;
  return protectedValue.test(normalized) || findSecrets(text).length > 0;
}
export function containsProtectedValue(text: string) {
  return protectedText(text, "constraint");
}
export function sensitiveWindowText(text: string) {
  return protectedText(text, "window");
}
