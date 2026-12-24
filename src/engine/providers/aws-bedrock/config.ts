import { definePlugin } from "@/engine/contract/define-plugin.ts";
import type { ProviderConfig } from "@/engine/contract/types.ts";
import { accountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import { composeFlatMessages } from "@/engine/providers/_shared/compose-flat.ts";
import { connectionHeaders, connectionInit } from "@/engine/providers/_shared/connection.ts";
import { PERMISSIVE_DEFERRED } from "@/engine/providers/_shared/effort-defaults.ts";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import { KEPT_THINKING_HEADROOM_TOKENS } from "@/engine/providers/_shared/thinking-off.ts";
import { errorTypeFromHeader } from "@/engine/providers/anthropic/bedrock/errors.ts";
import { invokeStreamPath, runtimeBaseUrl } from "@/engine/providers/anthropic/bedrock/models.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  isBedrockSsoCredential,
  isUsableBedrockCredential,
  loadFor,
} from "@/kernel/storage/credentials.ts";
import { auth, signInForms } from "./auth.ts";
import {
  alternateBedrockProfileId,
  BEDROCK_PROVIDER,
  bedrockProfileId,
  defaultBedrockModelId,
  familyFor,
  findRoute,
  listBedrockModels,
  runtimeBedrockModel,
} from "./routes.ts";
import { authorityFor, authorizationHeaders } from "./signing.ts";
import { translateRequest, translateResponse } from "./translate.ts";

const EXPIRED_TYPES: ReadonlySet<string> = new Set(["ExpiredTokenException", "ExpiredToken"]);
const OPENAI_CHAT_PATH = "/openai/v1/chat/completions";
const DENIED_MODEL_PATTERN =
  /not available for this account|marked by provider as legacy|doesn't exist or doesn't support this api|on-demand throughput isn.t supported/i;
const DAILY_TOKEN_CAP_PATTERN = /too many tokens per day/i;
const DAILY_CAP_COOLDOWN_MS = 15 * 60_000;

const deniedByAccount = new Map<string, Set<string>>();
const dailyCappedByAccount = new Map<string, Map<string, number>>();

export function recordDeniedBedrockModel(model: string): void {
  const account = accountFingerprint(BEDROCK_PROVIDER);
  const denied = deniedByAccount.get(account) ?? new Set<string>();
  denied.add(model);
  deniedByAccount.set(account, denied);
}

export function isBedrockModelDenied(model: string): boolean {
  return deniedByAccount.get(accountFingerprint(BEDROCK_PROVIDER))?.has(model) === true;
}

export function clearDeniedBedrockModels(): void {
  deniedByAccount.clear();
  dailyCappedByAccount.clear();
}

function markProfileDailyCapped(profileId: string): void {
  const account = accountFingerprint(BEDROCK_PROVIDER);
  const capped = dailyCappedByAccount.get(account) ?? new Map<string, number>();
  capped.set(profileId, Date.now() + DAILY_CAP_COOLDOWN_MS);
  dailyCappedByAccount.set(account, capped);
}

function isProfileDailyCapped(profileId: string): boolean {
  const capped = dailyCappedByAccount.get(accountFingerprint(BEDROCK_PROVIDER));
  if (!capped) return false;
  const expiresAt = capped.get(profileId);
  if (expiresAt === undefined) return false;
  if (Date.now() >= expiresAt) {
    capped.delete(profileId);
    return false;
  }
  return true;
}

export function sanitizeBedrockChatBody(body: unknown, profileId: string): Record<string, unknown> {
  const source = isRecord(body) ? body : {};
  const next: Record<string, unknown> = { ...source, model: profileId };
  const asksNoThinking = isRecord(next.thinking) && next.thinking.type === "disabled";
  delete next.thinking;
  delete next.output_config;
  if (Array.isArray(next.tools) && next.tools.length === 0) {
    delete next.tools;
    delete next.tool_choice;
    delete next.parallel_tool_calls;
  }
  if (asksNoThinking && typeof next.max_tokens === "number" && Number.isFinite(next.max_tokens)) {
    next.max_tokens = Math.floor(next.max_tokens) + KEPT_THINKING_HEADROOM_TOKENS;
  }
  return next;
}

function preparePayloadForProfile(
  model: string,
  profileId: string,
  region: string,
  body: unknown,
): {
  url: URL;
  payload: string;
  accept: string;
} {
  if (familyFor(model) === "anthropic") {
    return {
      url: new URL(`${runtimeBaseUrl(region)}${invokeStreamPath(profileId)}`),
      payload: JSON.stringify(body),
      accept: "application/json",
    };
  }
  return {
    url: new URL(`${runtimeBaseUrl(region)}${OPENAI_CHAT_PATH}`),
    payload: JSON.stringify(sanitizeBedrockChatBody(body, profileId)),
    accept: "text/event-stream",
  };
}

function toBedrockHttpError(
  response: Response,
  text: string,
  url: string,
  model: string,
  recordDenial: boolean,
): ProviderHttpError {
  const errorType = errorTypeFromHeader(response.headers.get("x-amzn-errortype"));
  if (
    recordDenial &&
    (response.status === 403 ||
      errorType === "AccessDeniedException" ||
      DENIED_MODEL_PATTERN.test(text))
  ) {
    recordDeniedBedrockModel(model);
  }
  const retryAfterHeader = response.headers.get("retry-after");
  const quota = detectQuotaExhaustion({
    provider: BEDROCK_PROVIDER,
    status: response.status,
    headers: response.headers,
    body: text,
    retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
  });
  return new ProviderHttpError({
    provider: BEDROCK_PROVIDER,
    status: response.status,
    body: text.length > 0 ? text : `${url} returned HTTP ${response.status}`,
    headers: response.headers,
    retryAfterHeader,
    shouldRetryHeader: response.headers.get("x-should-retry"),
    quotaExhausted:
      quota.quotaExhausted ||
      (response.status === 429 &&
        DAILY_TOKEN_CAP_PATTERN.test(text) &&
        familyFor(model) !== "anthropic"),
    quotaResetEpochMs: quota.resetEpochMs,
  });
}

export const config: ProviderConfig<"openai-completions"> = {
  provider: {
    id: BEDROCK_PROVIDER,
    api: "openai-completions",
    sourceId: "builtin",
    label: providerDisplayName(BEDROCK_PROVIDER),
    shortKey: BEDROCK_PROVIDER,
  },
  legacyModels: listBedrockModels,
  runtimeModel: runtimeBedrockModel,
  defaultModelId: defaultBedrockModelId,
  auth,
  beginLogin: { kind: "form", forms: signInForms },
  signupHint: "AWS IAM Identity Center, Bedrock API key, or AWS access key",
  modelAvailable: (id) =>
    !isBedrockModelDenied(id) &&
    (findRoute(id) !== undefined || /^(us-gov|us|eu|apac|global)\./.test(id)),
  fingerprint: () => ({ userAgent: othersideUserAgent(), extraHeaders: {} }),
  translateRequest,
  translateResponse,
  async *stream(ctx, body, signal) {
    const credential = await loadFor(BEDROCK_PROVIDER);
    if (!isUsableBedrockCredential(credential)) {
      throw new Error("Sign in to AWS Bedrock in /login.");
    }
    const configuredProfile = bedrockProfileId(ctx.model, credential.region);
    const siblingProfile =
      familyFor(ctx.model) === "anthropic"
        ? null
        : alternateBedrockProfileId(configuredProfile, credential.region);
    const preferSibling =
      siblingProfile !== null &&
      isProfileDailyCapped(configuredProfile) &&
      !isProfileDailyCapped(siblingProfile);
    const firstProfile = preferSibling ? siblingProfile : configuredProfile;
    const secondProfile = preferSibling ? configuredProfile : siblingProfile;

    const sendProfile = async (profileId: string) => {
      const { url, payload, accept } = preparePayloadForProfile(
        ctx.model,
        profileId,
        credential.region,
        body,
      );
      const headers: Record<string, string> = {
        Accept: accept,
        "Content-Type": "application/json",
        "User-Agent": othersideUserAgent(),
        ...connectionHeaders(ctx),
      };
      const send = async (refetch: boolean) => {
        const authority = await authorityFor(credential, refetch);
        return fetch(url, {
          method: "POST",
          redirect: "error",
          signal,
          ...connectionInit(ctx),
          headers: {
            ...headers,
            ...authorizationHeaders({
              authority,
              method: "POST",
              region: credential.region,
              url,
              headers,
              body: payload,
            }),
          },
          body: payload,
        });
      };
      let response = await send(false);
      if (
        !response.ok &&
        isBedrockSsoCredential(credential) &&
        EXPIRED_TYPES.has(errorTypeFromHeader(response.headers.get("x-amzn-errortype")))
      ) {
        await response.body?.cancel().catch(() => {});
        response = await send(true);
      }
      return { response, url };
    };

    const first = await sendProfile(firstProfile);
    if (first.response.ok) {
      if (!first.response.body) throw new Error("AWS Bedrock returned an empty response.");
      yield* readResponseBody(first.response.body);
      return;
    }

    const firstText = await first.response.text().catch(() => "");
    if (
      siblingProfile &&
      first.response.status === 429 &&
      DAILY_TOKEN_CAP_PATTERN.test(firstText)
    ) {
      markProfileDailyCapped(firstProfile);
    }

    const canFailover =
      secondProfile !== null &&
      (first.response.status === 429 || firstProfile !== configuredProfile);
    if (canFailover) {
      const second = await sendProfile(secondProfile);
      if (second.response.ok) {
        if (!second.response.body) throw new Error("AWS Bedrock returned an empty response.");
        yield* readResponseBody(second.response.body);
        return;
      }
      const secondText = await second.response.text().catch(() => "");
      if (second.response.status === 429 && DAILY_TOKEN_CAP_PATTERN.test(secondText)) {
        markProfileDailyCapped(secondProfile);
      }
      if (second.response.status === 429 || secondProfile === configuredProfile) {
        throw toBedrockHttpError(
          second.response,
          secondText,
          second.url.toString(),
          ctx.model,
          secondProfile === configuredProfile,
        );
      }
    }

    throw toBedrockHttpError(
      first.response,
      firstText,
      first.url.toString(),
      ctx.model,
      firstProfile === configuredProfile,
    );
  },
  featureFlags: { fastMode: false, thinkingSuffix: false, supportsImages: true },
  fallbackEfforts: { levels: [], default: null },
  deferredOverrides: PERMISSIVE_DEFERRED,
  promptAdapter: {},
  composeMessages: composeFlatMessages,
  usageDetails: { sourceLabel: "AWS Bedrock" },
  recoverableError: (error, ctx, attempt) =>
    classifyProviderError(error, {
      provider: BEDROCK_PROVIDER,
      model: ctx.model,
      attempt: attempt ?? 1,
    }),
};

export default definePlugin(config);
