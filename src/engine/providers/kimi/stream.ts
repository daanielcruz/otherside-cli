import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { connectionHeaders, connectionInit } from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import { requestSigning } from "@/engine/providers/kimi/auth.ts";
import {
  API_MESSAGES_URL as KIMI_MESSAGES_URL,
  authHeader as kimiAuthHeader,
  fingerprint as kimiFingerprint,
} from "@/engine/providers/kimi/fingerprint.ts";
import { refreshKimiQuotaWarning } from "@/engine/providers/kimi/usage.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export const kimiStream: StreamFn = async function* kimiStreamFn(
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const { signIn, apiKey, connection } = await requestSigning(ctx);
  noteRequestSigner(ctx, "kimi", signIn);
  const fp = kimiFingerprint(ctx);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": fp.userAgent,
    ...fp.extraHeaders,
    ...kimiAuthHeader(apiKey),
    ...connectionHeaders(ctx),
  };

  const resp = await fetch(KIMI_MESSAGES_URL, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
    ...connection,
    ...connectionInit(ctx),
  });

  // The body says whether the key is bad or only this model is out of reach.
  if (resp.status === 401) {
    const text = await resp.text().catch(() => "");
    throw new ProviderHttpError({
      provider: "kimi",
      status: 401,
      body: text,
      headers: resp.headers,
    });
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    const retryAfterHeader = resp.headers.get("retry-after");
    const quota = detectQuotaExhaustion({
      provider: "kimi",
      status: resp.status,
      headers: resp.headers,
      body: text,
      retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
    });
    throw new ProviderHttpError({
      provider: "kimi /coding/v1/messages",
      status: resp.status,
      body: text,
      retryAfterHeader,
      shouldRetryHeader: resp.headers.get("x-should-retry"),
      quotaExhausted: quota.quotaExhausted,
      quotaResetEpochMs: quota.resetEpochMs,
    });
  }
  if (!resp.body) {
    throw new Error("kimi stream: response had no body");
  }

  yield* readResponseBody(resp.body);
  void refreshKimiQuotaWarning(signIn).catch(() => {});
};
