import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import {
  createCodexStreamDeadline,
  throwIfCodexDeadlineTimedOut,
} from "@/engine/providers/codex/transport/deadline.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { CodexApiKeyCreds } from "@/kernel/storage/credentials.ts";
import { PLATFORM_RESPONSES_URL, platformStreamHeaders } from "./fingerprint.ts";

/** The body fields the public Responses API takes from a Codex request, in wire order. */
const PLATFORM_BODY_FIELDS = [
  "model",
  "instructions",
  "input",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "store",
  "stream",
  "include",
  "prompt_cache_key",
  "text",
  "service_tier",
] as const;

const ERROR_BODY_MAX_CHARS = 4096;

/**
 * A Codex request body as the public Responses API takes it: the full input
 * every time, nothing chained to an earlier response, and no client metadata.
 */
export function platformRequestBody(body: unknown): Record<string, unknown> {
  const source = isRecord(body) ? body : {};
  const out: Record<string, unknown> = {};
  for (const field of PLATFORM_BODY_FIELDS) {
    const value = source[field];
    if (value !== undefined && value !== null) out[field] = value;
  }
  out.stream = true;
  return out;
}

export interface PlatformStreamInput {
  credential: CodexApiKeyCreds;
  signIn: SessionSignIn;
  body: unknown;
  signal: AbortSignal | undefined;
}

/** One streamed Responses request over HTTP; a refused request fails with the Platform's own error. */
export async function* streamPlatform(input: PlatformStreamInput): AsyncIterable<Uint8Array> {
  const deadline = createCodexStreamDeadline(input.signal);
  try {
    const response = await fetch(PLATFORM_RESPONSES_URL, {
      ...signInConnectionInit("codex", input.signIn),
      method: "POST",
      headers: platformStreamHeaders(input.credential.apiKey),
      body: JSON.stringify(platformRequestBody(input.body)),
      signal: deadline.signal,
    });
    if (!response.ok) throw await platformHttpError(response);
    if (!response.body) {
      throw new ProviderHttpError({ provider: "codex", status: 200, body: "empty response body" });
    }
    for await (const value of readResponseBody(response.body)) {
      deadline.arm();
      yield value instanceof Uint8Array ? value : new Uint8Array(value);
    }
  } catch (err) {
    throwIfCodexDeadlineTimedOut(deadline);
    throw err;
  } finally {
    deadline.dispose();
  }
}

async function platformHttpError(response: Response): Promise<ProviderHttpError> {
  const text = (await response.text().catch(() => "")).slice(0, ERROR_BODY_MAX_CHARS);
  const retryAfterHeader = response.headers.get("retry-after");
  const quota = detectQuotaExhaustion({
    provider: "codex",
    status: response.status,
    body: text,
    headers: response.headers,
    retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
  });
  return new ProviderHttpError({
    provider: "codex",
    status: response.status,
    body: text,
    retryAfterHeader,
    headers: response.headers,
    quotaExhausted: quota.quotaExhausted,
    quotaResetEpochMs: quota.resetEpochMs,
  });
}
