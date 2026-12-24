import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { resolveSessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import {
  currentTokens,
  forceRefreshTokens,
  installationIdOf,
} from "@/engine/providers/codex/auth.ts";
import { buildHeaders, RESPONSES_URL } from "@/engine/providers/codex/fingerprint.ts";
import {
  buildCodexRequestMetadata,
  type CodexRequestMetadata,
} from "@/engine/providers/codex/metadata.ts";
import { codexServiceModel } from "@/engine/providers/codex/models.ts";
import {
  createCodexStreamDeadline,
  throwIfCodexDeadlineTimedOut,
} from "@/engine/providers/codex/transport/deadline.ts";
import {
  getSessionState,
  getTurnState,
  setTurnState,
} from "@/engine/providers/codex/transport/state.ts";
import { codexUsageToSseFrame, parseCodexUsageHeaders } from "@/engine/providers/codex/usage.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export function buildHttpBody(
  body: unknown,
  requestMetadata: CodexRequestMetadata,
): Record<string, unknown> {
  const src = (body ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.model === "string") out.model = codexServiceModel(src.model);
  out.stream = src.stream ?? true;
  if (src.service_tier !== undefined) out.service_tier = src.service_tier;
  if (src.instructions !== undefined) out.instructions = src.instructions;
  if (src.input !== undefined) out.input = src.input;
  if (src.tools !== undefined) out.tools = src.tools;
  if (src.tool_choice !== undefined) out.tool_choice = src.tool_choice;
  if (src.parallel_tool_calls !== undefined) out.parallel_tool_calls = src.parallel_tool_calls;
  out.reasoning = src.reasoning ?? null;
  if (src.store !== undefined) out.store = src.store;
  out.include = src.include ?? [];
  if (src.prompt_cache_key !== undefined) out.prompt_cache_key = src.prompt_cache_key;
  if (src.text !== undefined) out.text = src.text;
  out.client_metadata = requestMetadata.clientMetadata;
  if (src.access_programs !== undefined) out.access_programs = src.access_programs;
  return out;
}

async function readBodySnippet(res: Response, maxBytes = 4096): Promise<string> {
  try {
    const text = await res.text();
    return text.length > maxBytes ? text.slice(0, maxBytes) : text;
  } catch {
    return "";
  }
}

export async function* streamHttp(ctx: RequestContext, body: unknown): AsyncIterable<Uint8Array> {
  const signIn = resolveSessionSignIn(ctx, "codex");
  const tokens = await currentTokens(signIn);
  const installationId = await installationIdOf(signIn);
  const connection = signInConnectionInit("codex", signIn);
  const session = getSessionState(ctx.sessionId);
  const turnMetadata = buildCodexRequestMetadata({
    ctx,
    installationId,
    mainSessionId: session.conversationId,
    mainThreadId: session.threadId,
    windowGeneration: session.windowGeneration,
    requestKind: "turn",
  });
  const activeTurnId = turnMetadata.turnMetadata.turn_id || undefined;
  const turnState = getTurnState(ctx.sessionId, activeTurnId, tokens.accountId);
  const headers = buildHeaders({
    bearer: `Bearer ${tokens.accessToken}`,
    accountId: tokens.accountId,
    requestMetadata: turnMetadata,
    transport: "http",
    model: ctx.model,
    serviceTier: (body as Record<string, string> | null)?.service_tier,
    turnState,
  });
  const payload = buildHttpBody(body, turnMetadata);

  const deadline = createCodexStreamDeadline(ctx.abortSignal);
  try {
    const init: RequestInit = {
      ...connection,
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      signal: deadline.signal,
    };

    noteRequestSigner(ctx, "codex", signIn);
    let res = await fetch(RESPONSES_URL, init);
    if (res.status === 401) {
      // Reload first — another flow may have already refreshed; only hit the
      // OAuth endpoint when the stored token is the one the server rejected.
      let newTokens = await currentTokens(signIn).catch(() => null);
      if (!newTokens || newTokens.accessToken === tokens.accessToken) {
        newTokens = await forceRefreshTokens(tokens, signIn).catch(() => null);
      }
      if (newTokens && newTokens.accessToken !== tokens.accessToken) {
        const retryHeaders = buildHeaders({
          bearer: `Bearer ${newTokens.accessToken}`,
          accountId: newTokens.accountId,
          requestMetadata: turnMetadata,
          transport: "http",
          model: ctx.model,
          serviceTier: (body as Record<string, string> | null)?.service_tier,
          turnState: getTurnState(ctx.sessionId, activeTurnId, newTokens.accountId),
        });
        const retryInit: RequestInit = {
          ...connection,
          method: "POST",
          headers: retryHeaders,
          body: JSON.stringify(payload),
          signal: deadline.signal,
        };
        noteRequestSigner(ctx, "codex", signIn);
        res = await fetch(RESPONSES_URL, retryInit);
      }
    }
    if (!res.ok) {
      const text = await readBodySnippet(res);
      const retryAfterHeader = res.headers.get("retry-after");
      const quota = detectQuotaExhaustion({
        provider: "codex",
        status: res.status,
        body: text,
        headers: res.headers,
        retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
      });
      throw new ProviderHttpError({
        provider: "codex",
        status: res.status,
        body: text,
        retryAfterHeader,
        headers: res.headers,
        quotaExhausted: quota.quotaExhausted,
        quotaResetEpochMs: quota.resetEpochMs,
      });
    }
    if (!res.body) {
      throw new ProviderHttpError({
        provider: "codex",
        status: 200,
        body: "empty response body",
      });
    }

    const responseTurnState = res.headers.get("x-codex-turn-state");
    if (responseTurnState) {
      setTurnState(ctx.sessionId, activeTurnId, responseTurnState, tokens.accountId);
    }

    const usage = parseCodexUsageHeaders(res.headers);
    if (usage) {
      yield codexUsageToSseFrame(usage);
    }

    for await (const value of readResponseBody(res.body)) {
      deadline.arm();
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      yield chunk;
    }
  } catch (err) {
    throwIfCodexDeadlineTimedOut(deadline);
    throw err;
  } finally {
    deadline.dispose();
  }
}
