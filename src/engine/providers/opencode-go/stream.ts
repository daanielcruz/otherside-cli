import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { connectionHeaders, connectionInit } from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import {
  currentOpenCodeGoSigning,
  forceRefreshTokens,
  openCodeGoRequestSigning,
} from "@/engine/providers/opencode-go/auth.ts";
import { wireBody } from "@/engine/providers/opencode-go/envelope.ts";
import {
  authHeader,
  messagesUrl,
  requestHeaders,
} from "@/engine/providers/opencode-go/fingerprint.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export const stream: StreamFn = async function* openCodeGoStream(
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const signing = await openCodeGoRequestSigning(ctx);
  const url = messagesUrl();
  const payload = JSON.stringify(wireBody(body));

  const send = (token: string): Promise<Response> => {
    noteRequestSigner(ctx, "opencode-go", signing.signIn);
    return fetchOrUnreachable(url, {
      ...signing.connection,
      method: "POST",
      headers: {
        ...requestHeaders(ctx),
        ...authHeader(token),
        ...connectionHeaders(ctx),
      },
      body: payload,
      signal,
      ...connectionInit(ctx),
    });
  };

  let response = await send(signing.bearerToken);
  if (response.status === 401 && signing.isOAuth) {
    // Another process may have rotated the single-use refresh token first;
    // re-check current tokens before forcing a network refresh.
    let next = await currentOpenCodeGoSigning(signing.signIn).catch(() => null);
    if (!next || next.bearerToken === signing.bearerToken) {
      const refreshed = await forceRefreshTokens(signing.priorTokens, signing.signIn).catch(
        () => null,
      );
      if (refreshed) {
        next = { ...signing, bearerToken: refreshed.accessToken, priorTokens: refreshed };
      }
    }
    if (next && next.bearerToken !== signing.bearerToken) {
      response = await send(next.bearerToken);
    }
  }

  await assertOk(response, url);
  if (!response.body) throw new Error("opencode-go stream: response had no body");
  yield* readResponseBody(response.body);
};

async function fetchOrUnreachable(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `opencode-go: cannot reach ${url} (${reason}). Check the network and try again.`,
    );
  }
}

async function assertOk(response: Response, url: string): Promise<void> {
  if (response.ok) return;
  const text = await response.text().catch(() => "");
  const retryAfterHeader = response.headers.get("retry-after");
  const quota = detectQuotaExhaustion({
    provider: "opencode-go",
    status: response.status,
    headers: response.headers,
    body: text,
    retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
  });
  throw new ProviderHttpError({
    provider: "opencode-go",
    status: response.status,
    body: text.length > 0 ? text : `${url} returned HTTP ${response.status}`,
    headers: response.headers,
    retryAfterHeader,
    shouldRetryHeader: response.headers.get("x-should-retry"),
    quotaExhausted: quota.quotaExhausted,
    quotaResetEpochMs: quota.resetEpochMs,
  });
}
