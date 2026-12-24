import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { connectionHeaders, connectionInit } from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import { zaiRequestSigning } from "@/engine/providers/zai/auth.ts";
import {
  API_MESSAGES_URL as ZAI_MESSAGES_URL,
  authHeader as zaiAuthHeader,
  fingerprint as zaiFingerprint,
} from "@/engine/providers/zai/fingerprint.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export const zaiStream: StreamFn = async function* zaiStreamFn(
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const { signIn, chatCredential, connection } = await zaiRequestSigning(ctx);
  noteRequestSigner(ctx, "zai", signIn);
  const fp = zaiFingerprint(ctx);

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "user-agent": fp.userAgent,
    ...fp.extraHeaders,
    ...zaiAuthHeader(chatCredential),
    ...connectionHeaders(ctx),
  };

  const resp = await fetch(ZAI_MESSAGES_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
    ...connection,
    ...connectionInit(ctx),
  });

  if (resp.status === 401) {
    const text = await resp.text().catch(() => "");
    throw new Error(
      `HTTP 401 from zai /anthropic/v1/messages: ${truncateEllipsis(text, 300)} — ${signInGuidance("zai")}`,
    );
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    const retryAfterHeader = resp.headers.get("retry-after");
    const quota = detectQuotaExhaustion({
      provider: "zai",
      status: resp.status,
      headers: resp.headers,
      body: text,
      retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
    });
    throw new ProviderHttpError({
      provider: "zai /anthropic/v1/messages",
      status: resp.status,
      body: text,
      retryAfterHeader,
      shouldRetryHeader: resp.headers.get("x-should-retry"),
      quotaExhausted: quota.quotaExhausted,
      quotaResetEpochMs: quota.resetEpochMs,
    });
  }
  if (!resp.body) {
    throw new Error("zai stream: response had no body");
  }

  yield* readResponseBody(resp.body);
};
