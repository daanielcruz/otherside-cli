import {
  defaultComposeForkSystem,
  defaultComposeForkUserBlock,
} from "@/engine/contract/defaults/fork-compose.ts";
import { defaultInjectHeaders } from "@/engine/contract/defaults/inject-headers.ts";
import { prepareRequestImages } from "@/engine/contract/defaults/prepare-request-images.ts";
import { admitSpeech } from "@/engine/contract/defaults/speech-audio.ts";
import { mediaItemLimitFor, stripExcessMedia } from "@/engine/contract/defaults/strip-media.ts";
import { withholdRefusals } from "@/engine/contract/defaults/withheld-refusals.ts";
import {
  currentValue,
  providerContentIdleTimeoutMs,
  providerEmitsKeepalive,
} from "@/engine/contract/provider-fields.ts";
import type { Provider, ProviderConfig, ProviderRequest } from "@/engine/contract/types.ts";
import type { ModelEntry } from "@/engine/model/catalog.ts";
import type { Api } from "@/engine/translator/dispatch/types.ts";
import { requestBodyBytes } from "@/engine/transport/_infra/classify/request-size.ts";
import { reportAttemptProgress } from "@/engine/transport/_infra/classify/waiting.ts";
import {
  getContentIdleTimeoutMs,
  wrapProviderEventsWithContentIdleTimeout,
} from "@/kernel/std/stream/content-idle-timeout.ts";
import {
  KEEPALIVE_BYTE_SILENCE_LIMIT_MS,
  maybeGuardByteIterableSilence,
} from "@/kernel/std/stream/idle-timeout.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export function buildProvider<A extends Api>(config: ProviderConfig<A>): Provider {
  const fingerprint = requireField(config, "fingerprint");
  const translateRequest = requireField(config, "translateRequest");
  const translateResponse = requireField(config, "translateResponse");
  const stream = requireField(config, "stream");
  const featureFlags = requireField(config, "featureFlags");
  const defaultModelId = requireField(config, "defaultModelId");
  const fallbackEfforts = requireField(config, "fallbackEfforts");
  const deferredOverrides = requireField(config, "deferredOverrides");
  const promptAdapter = requireField(config, "promptAdapter");
  const recoverableError = requireField(config, "recoverableError");
  const usageDetails = requireField(config, "usageDetails");
  const beginLogin = requireField(config, "beginLogin");
  const composeMessages = requireField(config, "composeMessages");
  const auth = requireField(config, "auth");

  const composeForkSystem = config.composeForkSystem ?? defaultComposeForkSystem;
  const composeForkUserBlock = config.composeForkUserBlock ?? defaultComposeForkUserBlock;
  const modelAvailable = config.modelAvailable ?? (() => true);
  const allowsCustomModel = config.allowsCustomModel ?? false;
  const models = (): readonly ModelEntry[] =>
    typeof config.legacyModels === "function" ? config.legacyModels() : (config.legacyModels ?? []);

  return {
    id: config.provider.id,
    auth,
    label: config.provider.label,
    shortKey: config.provider.shortKey,
    ...(config.signupHint !== undefined ? { signupHint: config.signupHint } : {}),
    featureFlags: () => featureFlags,
    modelAvailable: (modelId, ctx) => modelAvailable(modelId, ctx),
    defaultModelId: () =>
      typeof defaultModelId === "function" ? defaultModelId() : defaultModelId,
    fallbackEfforts: () => fallbackEfforts,
    allowsCustomModel: () => allowsCustomModel,
    fingerprint,
    injectHeaders: (ctx) => defaultInjectHeaders(ctx, fingerprint),
    // Requests with too many media items (or too many media bytes) are
    // rejected server-side with a confusing error. Prepare route-safe copies,
    // then silently drop the OLDEST media right before the body is built.
    // Every body is built here, so this is where refusal wording is withheld.
    translateRequest: (ctx, messages, tools) => {
      const admitted = admitSpeech(withholdRefusals(messages), {
        modelListens: config.audioAnalysis?.models.includes(ctx.model) === true,
        mainConversation: ctx.agentId === undefined && ctx.disableThinking !== true,
      });
      const prepared = prepareRequestImages(admitted, {
        provider: ctx.provider,
        model: ctx.model,
      });
      return translateRequest(
        ctx,
        stripExcessMedia(prepared, mediaItemLimitFor(ctx.model, models())),
        tools,
      );
    },
    startStreamAttempt: (ctx, body) => {
      const attemptAbort = new AbortController();
      const signal = ctx.abortSignal
        ? AbortSignal.any([ctx.abortSignal, attemptAbort.signal])
        : attemptAbort.signal;
      const uploadBytes = requestBodyBytes(body);
      const keepaliveProven = providerEmitsKeepalive(config, ctx);
      const raw = maybeGuardByteIterableSilence(
        reportingBytes(ctx, stream(ctx, body, signal)),
        keepaliveProven ? KEEPALIVE_BYTE_SILENCE_LIMIT_MS : undefined,
        (error) => attemptAbort.abort(error),
        uploadBytes,
      );
      const request: ProviderRequest = { ctx, body };
      const events = wrapProviderEventsWithContentIdleTimeout(translateResponse(raw, request), {
        timeoutMs: getContentIdleTimeoutMs(providerContentIdleTimeoutMs(config, ctx)),
        uploadBytes,
        keepaliveProven,
        onTimeout: (error) => attemptAbort.abort(error),
      });
      return {
        events: finalizeResponseErrors(events, request),
        abort: (reason) => attemptAbort.abort(reason),
      };
    },
    defaultModels: () => [...models()],
    deferredOverrides: () => deferredOverrides,
    promptAdapter: () => promptAdapter,
    recoverableError,
    ...(config.createRequestRecovery
      ? { createRequestRecovery: config.createRequestRecovery }
      : {}),
    ...(config.retryBudget ? { retryBudget: config.retryBudget } : {}),
    ...(config.getResumeBody ? { getResumeBody: config.getResumeBody } : {}),
    ...(config.webSearch ? { webSearch: config.webSearch } : {}),
    ...(config.applyTrailingCacheControl
      ? { applyTrailingCacheControl: config.applyTrailingCacheControl }
      : {}),
    ...(config.onCompactionSucceeded
      ? { onCompactionSucceeded: config.onCompactionSucceeded }
      : {}),
    ...(config.onTurnEnd ? { onTurnEnd: config.onTurnEnd } : {}),
    usageDetails: (ctx) => currentValue(usageDetails, ctx),
    beginLogin: () => beginLogin,
    composeForkSystem,
    composeForkUserBlock,
    composeMessages,
  };
}

/** Each chunk tells whoever follows the request that data is still arriving. */
async function* reportingBytes(
  ctx: RequestContext,
  source: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  for await (const chunk of source) {
    reportAttemptProgress(ctx, "data");
    yield chunk;
  }
}

async function* finalizeResponseErrors(
  events: AsyncIterable<ProviderEvent>,
  request: ProviderRequest,
): AsyncIterable<ProviderEvent> {
  try {
    yield* events;
  } catch (error) {
    if (request.ctx.abortSignal?.aborted || !request.finalizeResponseError) throw error;
    yield* request.finalizeResponseError(error);
  }
}

function requireField<A extends Api, K extends keyof ProviderConfig<A>>(
  config: ProviderConfig<A>,
  key: K,
): NonNullable<ProviderConfig<A>[K]> {
  const v = config[key];
  if (v == null)
    throw new Error(`ProviderConfig[${config.provider.id}].${String(key)} is required`);
  return v as NonNullable<ProviderConfig<A>[K]>;
}
