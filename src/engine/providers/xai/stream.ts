import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { resolveSessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import {
  connectionHeaders,
  connectionInit,
  signInConnectionInit,
} from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import { currentTokens, forceRefreshTokens } from "@/engine/providers/xai/auth.ts";
import {
  authHeaderValue,
  inferenceHeaders,
  RESPONSES_URL,
} from "@/engine/providers/xai/fingerprint.ts";
import { normalizeGrokBody } from "@/engine/providers/xai/normalize.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";

export const xaiStream: StreamFn = async function* xaiStreamFn(
  ctx,
  body,
  signal,
): AsyncIterable<Uint8Array> {
  const signIn = resolveSessionSignIn(ctx, "xai");
  const connection = signInConnectionInit("xai", signIn);
  const tokens = await currentTokens(signIn);

  const payload = JSON.stringify(normalizeGrokBody(body));
  const request = (accessToken: string): Promise<Response> => {
    noteRequestSigner(ctx, "xai", signIn);
    return fetch(RESPONSES_URL, {
      ...connection,
      method: "POST",
      headers: {
        ...inferenceHeaders(authHeaderValue(accessToken), ctx),
        ...connectionHeaders(ctx),
      },
      // Aux one-shot paths inject zai/anthropic-wire fields after translate; strip
      // them to the Responses dialect before the request leaves.
      body: payload,
      signal,
      ...connectionInit(ctx),
    });
  };

  let resp = await request(tokens.accessToken);
  if (resp.status === 401) {
    // Reload first — another flow may have already refreshed; only hit the
    // OAuth endpoint when the stored token is the one the server rejected.
    let newTokens = await currentTokens(signIn).catch(() => null);
    if (!newTokens || newTokens.accessToken === tokens.accessToken) {
      newTokens = await forceRefreshTokens(tokens, signIn).catch(() => null);
    }
    if (newTokens && newTokens.accessToken !== tokens.accessToken) {
      resp = await request(newTokens.accessToken);
    }
  }

  // The body says whether the key is bad or only this model is out of reach.
  if (resp.status === 401) {
    const text = await resp.text().catch(() => "");
    throw new ProviderHttpError({
      provider: "xai",
      status: 401,
      body: text,
      headers: resp.headers,
    });
  }
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    const retryAfterHeader = resp.headers.get("retry-after");
    const quota = detectQuotaExhaustion({
      provider: "xai",
      status: resp.status,
      headers: resp.headers,
      body: text,
      retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
    });
    throw new ProviderHttpError({
      provider: "xai /v1/responses",
      status: resp.status,
      body: text,
      retryAfterHeader,
      shouldRetryHeader: resp.headers.get("x-should-retry"),
      quotaExhausted: quota.quotaExhausted,
      quotaResetEpochMs: quota.resetEpochMs,
    });
  }
  if (!resp.body) {
    throw new Error("grok stream: response had no body");
  }

  yield* readResponseBody(resp.body);
};
