import { definePlugin } from "@/engine/contract/define-plugin.ts";
import type { ProviderConfig } from "@/engine/contract/types.ts";
import { composeFlatMessages } from "@/engine/providers/_shared/compose-flat.ts";
import { connectionHeaders, connectionInit } from "@/engine/providers/_shared/connection.ts";
import { PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import { makeGoogleRecoverableError } from "@/engine/providers/_shared/google-fallback.ts";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import { KEPT_THINKING_HEADROOM_TOKENS } from "@/engine/providers/_shared/thinking-off.ts";
import {
  INTERLEAVED_THINKING_BETA,
  requestUsesDeferredToolLoading,
  TOOL_SEARCH_TOOL_BETA,
} from "@/engine/providers/anthropic/betas.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  type GoogleCloudCredential,
  isGoogleCloudApiKeyCredential,
  isUsableGoogleCloudCredential,
  loadFor,
} from "@/kernel/storage/credentials.ts";
import { studioEndpoint, studioHeaders, studioWireBody } from "./ai-studio.ts";
import { auth, cloudAccessToken, geminiApiKeyForm, projectForm } from "./auth.ts";
import { googleCloudSourceLabel } from "./lane.ts";
import {
  CLOUD_PROVIDER,
  cloudEndpoint,
  defaultGoogleCloudModelId,
  findRoute,
  listGoogleCloudModels,
  protocolFor,
} from "./routes.ts";
import { translateRequest, translateResponse } from "./translate.ts";

interface CloudRequestTarget {
  url: string;
  body: unknown;
  authHeaders: Record<string, string>;
}

export function vertexAnthropicBetas(model: string, body: unknown): string[] {
  if (protocolFor(model) !== "anthropic") return [];
  const betas: string[] = [];
  if (isRecord(body) && body.thinking !== undefined) betas.push(INTERLEAVED_THINKING_BETA);
  if (requestUsesDeferredToolLoading(body)) betas.push(TOOL_SEARCH_TOOL_BETA);
  return betas;
}

export function sanitizeCloudWireBody(model: string, body: unknown): unknown {
  const protocol = protocolFor(model);
  if (protocol === "google" || protocol === "anthropic" || !isRecord(body)) return body;
  const next: Record<string, unknown> = { ...body };
  const asksNoThinking = isRecord(next.thinking) && next.thinking.type === "disabled";
  delete next.thinking;
  delete next.output_config;
  if (Array.isArray(next.tools) && next.tools.length === 0) {
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
  }
  if (protocol === "meta") {
    delete next.max_tokens;
    delete next.temperature;
    return next;
  }
  if (asksNoThinking && typeof next.max_tokens === "number" && Number.isFinite(next.max_tokens)) {
    next.max_tokens = Math.floor(next.max_tokens) + KEPT_THINKING_HEADROOM_TOKENS;
  }
  return next;
}

async function requestTarget(
  settings: GoogleCloudCredential,
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): Promise<CloudRequestTarget> {
  if (isGoogleCloudApiKeyCredential(settings)) {
    return {
      url: studioEndpoint(ctx.model),
      body: studioWireBody(ctx.model, body),
      authHeaders: studioHeaders(settings.apiKey),
    };
  }
  const url = cloudEndpoint(settings.project, ctx.model);
  const token = await cloudAccessToken(settings.account, signal);
  return {
    url,
    body: sanitizeCloudWireBody(ctx.model, body),
    authHeaders: {
      Authorization: `Bearer ${token}`,
      "X-Goog-User-Project": settings.project,
    },
  };
}

async function assertCloudOk(response: Response, url: string): Promise<void> {
  if (response.ok) return;
  const text = await response.text().catch(() => "");
  const retryAfterHeader = response.headers.get("retry-after");
  const quota = detectQuotaExhaustion({
    provider: CLOUD_PROVIDER,
    status: response.status,
    headers: response.headers,
    body: text,
    retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
  });
  throw new ProviderHttpError({
    provider: CLOUD_PROVIDER,
    status: response.status,
    body: text.length > 0 ? text : `${url} returned HTTP ${response.status}`,
    retryAfterHeader,
    shouldRetryHeader: response.headers.get("x-should-retry"),
    quotaExhausted: quota.quotaExhausted,
    quotaResetEpochMs: quota.resetEpochMs,
  });
}

export const config: ProviderConfig<"openai-completions"> = {
  provider: {
    id: CLOUD_PROVIDER,
    api: "openai-completions",
    sourceId: "builtin",
    label: providerDisplayName(CLOUD_PROVIDER),
    shortKey: CLOUD_PROVIDER,
  },
  legacyModels: listGoogleCloudModels,
  defaultModelId: defaultGoogleCloudModelId,
  auth,
  beginLogin: { kind: "form", forms: [projectForm, geminiApiKeyForm] },
  signupHint: "Use your gcloud login and billing project, or a Gemini API key",
  modelAvailable: (id) => findRoute(id) !== undefined,
  fingerprint: () => ({ userAgent: othersideUserAgent(), extraHeaders: {} }),
  translateRequest,
  translateResponse,
  async *stream(ctx, body, signal) {
    const settings = await loadFor(CLOUD_PROVIDER);
    if (!isUsableGoogleCloudCredential(settings)) {
      throw new Error("Select a Google Cloud project in /login.");
    }
    const { url, body: wireBody, authHeaders } = await requestTarget(settings, ctx, body, signal);
    const betas = vertexAnthropicBetas(ctx.model, wireBody);
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal,
      ...connectionInit(ctx),
      headers: {
        ...authHeaders,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "User-Agent": othersideUserAgent(),
        ...(betas.length > 0 ? { "anthropic-beta": betas.join(",") } : {}),
        ...connectionHeaders(ctx),
      },
      body: JSON.stringify(wireBody),
    });
    await assertCloudOk(response, url);
    if (!response.body) throw new Error("Google Cloud returned an empty response.");
    yield* readResponseBody(response.body);
  },
  featureFlags: { fastMode: false, thinkingSuffix: false, supportsImages: true },
  fallbackEfforts: { levels: [], default: null },
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: {},
  composeMessages: composeFlatMessages,
  usageDetails: () => ({ sourceLabel: googleCloudSourceLabel() }),
  recoverableError: makeGoogleRecoverableError({
    providerId: CLOUD_PROVIDER,
    rateLimitErrorCtor: ProviderHttpError,
    httpErrorCtor: ProviderHttpError,
  }),
};

export default definePlugin(config);
