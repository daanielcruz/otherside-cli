import type { ErrorMeta } from "@/kernel/std/types/error-meta.ts";
import { API_MESSAGES_URL } from "./_infra/fingerprint.ts";

function capacityStatusHint(): string {
  const endpoint = new URL(API_MESSAGES_URL);
  return endpoint.origin === "https://api.anthropic.com"
    ? " If it persists, check https://status.claude.com."
    : ` If it persists, check your inference gateway (${endpoint.host}).`;
}

export function anthropicErrorText(input: {
  status?: number;
  detail: string;
  model: string;
}): string {
  const { status, detail, model } = input;
  if (status === 401 || status === 403) return `Please run /login · API Error: ${status} ${detail}`;
  if (status === 404)
    return `There's an issue with the selected model (${model}). It may not exist or you may not have access to it. Run /model to pick a different model.`;
  if (status === 429) return `API Error: Request rejected (429) · ${detail}`;
  if (status === 529)
    return `API Error: Repeated 529 Overloaded errors. The API is at capacity \u2014 this is usually temporary. Try again in a moment.${capacityStatusHint()}`;
  if (status !== undefined && status >= 500)
    return `API Error: ${status} ${detail}. This is a server-side issue, usually temporary \u2014 try again in a moment.${capacityStatusHint()}`;
  return `API Error: ${status === undefined ? "" : `${status} `}${detail}`;
}

export interface FailureTextInput {
  status?: number;
  detail: string;
  model: string;
  meta?: ErrorMeta;
}

/** How a failed request to the Anthropic API reads in the transcript. */
export function directFailureText(input: FailureTextInput): string {
  const { meta } = input;
  if (meta?.errorClass === "context-window") return "Prompt is too long";
  if (meta?.errorClass === "request-too-large") {
    return meta.summary.replace(
      /(\d+(?:\.\d+)?) (KB|MB|GB)\b/g,
      (_, amount: string, unit: string) => `${Number(amount)}${unit}`,
    );
  }
  return anthropicErrorText(input);
}
