import { isRecord } from "@/kernel/std/value-guards.ts";

const REFUSAL_REASON_LIMIT = 240;

/** The words a refusal's body gives as its reason, wherever the service put them; null without any. */
function serviceReason(body: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const error = isRecord(parsed.error) ? parsed.error : parsed;
  const reason = [
    error.message,
    error.detail,
    parsed.detail,
    parsed.message,
    error.code,
    error.type,
  ].find((value): value is string => typeof value === "string" && value.trim().length > 0);
  if (reason === undefined) return null;
  const text = reason.trim().replace(/\s+/g, " ");
  return text.length > REFUSAL_REASON_LIMIT ? `${text.slice(0, REFUSAL_REASON_LIMIT)}…` : text;
}

/** Why a call or session create was refused: the service's own reason when it gave one, with the status. */
export function refusalDetail(status: number, body: string): string {
  const reason = serviceReason(body);
  if (reason === null) return `The call was answered with HTTP ${status}.`;
  return `The service said: ${reason.replace(/[.\s]+$/, "")} (HTTP ${status}).`;
}
