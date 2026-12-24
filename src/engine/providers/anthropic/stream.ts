import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { isSessionSignInStop } from "@/engine/accounts/session-sign-in.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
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
import { anthropicCustomHeaders } from "@/engine/providers/anthropic/_infra/custom-headers.ts";
import {
  API_MESSAGES_URL as ANTHROPIC_MESSAGES_URL,
  fingerprint as anthropicFingerprint,
} from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { cachedExtraUsageBlockReason as anthropicCacheExtraUsageDisabledReason } from "@/engine/providers/anthropic/access.ts";
import {
  type AnthropicRequestAuth,
  currentRequestAuth,
  forceRefreshTokens,
  messagesAuthHeaders,
  workspaceGuidanceFor,
} from "@/engine/providers/anthropic/auth.ts";
import { postMessagesBody } from "@/engine/providers/anthropic/body-compression.ts";
import { ingestAnthropicHeaders } from "@/engine/providers/anthropic/rate-limits.ts";
import {
  anthropicSignInFor,
  type SessionSignIn,
} from "@/engine/providers/anthropic/request-sign-in.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

function requestHeaders(
  auth: AnthropicRequestAuth,
  fp: { userAgent: string; extraHeaders: Record<string, string> },
  ctx: RequestContext,
): Record<string, string> {
  return messagesAuthHeaders(auth, {
    "Content-Type": "application/json",
    Accept: "application/json",
    "User-Agent": fp.userAgent,
    ...fp.extraHeaders,
    ...connectionHeaders(ctx),
    ...anthropicCustomHeaders(),
  });
}

export class ApiKeyRejection extends ProviderHttpError {}

/** A failed renewal of the standard sign-in reads as no credential; an extra sign-in's stop ends the request. */
function rethrowStop(error: unknown): null {
  if (isSessionSignInStop(error)) throw error;
  return null;
}

export type { SessionSignIn };

function throwUnauthorized(text: string): never {
  throw new Error(
    `HTTP 401 from /v1/messages: ${truncateEllipsis(text, 300)} — ${signInGuidance("anthropic")}`,
  );
}

export const anthropicStream: StreamFn = async function* anthropicStreamFn(
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const signIn = anthropicSignInFor(ctx);
  const auth = await currentRequestAuth(signIn);
  const fp = anthropicFingerprint(ctx, body);
  const serializedBody = JSON.stringify(body);
  let signer = noteRequestSigner(ctx, "anthropic", signIn);
  const post = async (requestAuth: AnthropicRequestAuth) => {
    signer = noteRequestSigner(ctx, "anthropic", signIn);
    return postMessagesBody(
      ANTHROPIC_MESSAGES_URL,
      serializedBody,
      {
        method: "POST",
        headers: requestHeaders(requestAuth, fp, ctx),
        signal,
        ...connectionInit(ctx),
        ...signInConnectionInit("anthropic", signIn),
      },
      signIn,
    );
  };

  let resp = await post(auth);

  if (resp.status === 401 && auth.kind === "oauth") {
    // Reload before refreshing: another flow may have rotated the token.
    let next = await currentRequestAuth(signIn).catch(rethrowStop);
    if (
      !next ||
      (next.kind === "oauth" && next.credential.accessToken === auth.credential.accessToken)
    ) {
      const tokens = await forceRefreshTokens(signIn, auth.credential).catch(rethrowStop);
      next = tokens ? { kind: "oauth", credential: tokens } : null;
    }
    if (
      next &&
      (next.kind === "api_key" || next.credential.accessToken !== auth.credential.accessToken)
    ) {
      resp = await post(next);
    } else {
      const text = await resp.text().catch(() => "");
      throwUnauthorized(text);
    }
  }

  const overageReason = resp.headers.get("anthropic-ratelimit-unified-overage-disabled-reason");
  void anthropicCacheExtraUsageDisabledReason(signIn, overageReason);
  ingestAnthropicHeaders(resp.headers, signer);
  const responseRequestId = resp.headers.get("request-id");
  if (responseRequestId) ctx.responseRequestId = responseRequestId;
  else delete ctx.responseRequestId;

  if (resp.status === 401 && auth.kind === "oauth") {
    const text = await resp.text().catch(() => "");
    throwUnauthorized(text);
  }
  if (!resp.ok) {
    const rawText = await resp.text().catch(() => "");
    const text =
      auth.kind === "api_key" ? rawText.replaceAll(auth.credential.apiKey, "[redacted]") : rawText;
    const retryAfterHeader = resp.headers.get("retry-after");
    const quota = detectQuotaExhaustion({
      provider: "anthropic",
      status: resp.status,
      headers: resp.headers,
      body: text,
      retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
    });
    const guidance = workspaceGuidanceFor(text);
    const HttpError =
      resp.status === 401 && auth.kind === "api_key" ? ApiKeyRejection : ProviderHttpError;
    throw new HttpError({
      provider: "anthropic",
      status: resp.status,
      body: guidance ? `${text}\n\n${guidance}` : text,
      retryAfterHeader,
      shouldRetryHeader: resp.headers.get("x-should-retry"),
      quotaExhausted: quota.quotaExhausted,
      quotaResetEpochMs: quota.resetEpochMs,
    });
  }
  if (!resp.body) {
    throw new Error("anthropic stream: response had no body");
  }

  yield* readResponseBody(resp.body);
};
