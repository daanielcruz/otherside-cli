import type {
  ApiProvider,
  ProviderConfig,
  ProviderServiceContext,
} from "@/engine/contract/types.ts";
import { composeFlatMessages } from "@/engine/providers/_shared/compose-flat.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import {
  Auth,
  beginLogin as codexBeginLogin,
  isCodexTokens,
} from "@/engine/providers/codex/auth.ts";
import { CODEX_SPOKEN_VOICES } from "@/engine/providers/codex/conversation/voices.ts";
import { codexExtraSignIns } from "@/engine/providers/codex/extra-sign-ins.ts";
import { fingerprint } from "@/engine/providers/codex/fingerprint.ts";
import {
  codexLaneFacts,
  codexLaneFor,
  codexSignInForQuestion,
  codexSignInLane,
  codexSignInModelAvailable,
  storedCodexLane,
} from "@/engine/providers/codex/lane.ts";
import { MODELS } from "@/engine/providers/codex/models.ts";
import { codexApiKeyForm } from "@/engine/providers/codex/platform/sign-in.ts";
import { codexPromptAdapter } from "@/engine/providers/codex/prompt-adapter.ts";
import { translateResponseCodex as translateResponse } from "@/engine/providers/codex/stream.ts";
import { translateRequestCodex as translateRequest } from "@/engine/providers/codex/translate.ts";
import { stream as codexStream } from "@/engine/providers/codex/transport/index.ts";
import {
  advanceWindow,
  markEncryptedReasoningRejected,
} from "@/engine/providers/codex/transport/state.ts";
import {
  CodexWsConnectionLimitError,
  CodexWsPreviousResponseNotFoundError,
  isCodexWsConnectionLimitMessage,
  isCodexWsPreviousResponseNotFoundMessage,
  PREVIOUS_RESPONSE_NOT_FOUND_CODE,
  PREVIOUS_RESPONSE_NOT_FOUND_MESSAGE,
  WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE,
  WEBSOCKET_CONNECTION_LIMIT_REACHED_MESSAGE,
} from "@/engine/providers/codex/transport/ws-router.ts";
import { resetSessionSocketContinuation } from "@/engine/providers/codex/transport/ws-socket-pool.ts";
import { searchCodex } from "@/engine/tools/codex.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { providerDisplayName } from "@/kernel/std/types/provider-ids.ts";

function chatgptServiceReady(ctx: ProviderServiceContext | null): boolean {
  const signIn = codexSignInForQuestion(ctx);
  if (!signIn) return false;
  const lane =
    signIn.kind === "standard" && ctx?.credentials
      ? storedCodexLane(ctx.credentials)
      : codexSignInLane(signIn);
  return codexLaneFacts(lane).chatgptAccount;
}

function bodyCarriesConnectionLimit(body: string): boolean {
  if (isCodexWsConnectionLimitMessage(body)) return true;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    return parsed.error?.code === WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE;
  } catch {
    return body.includes(`"code":"${WEBSOCKET_CONNECTION_LIMIT_REACHED_CODE}"`);
  }
}

function bodyCarriesPreviousResponseNotFound(body: string): boolean {
  if (isCodexWsPreviousResponseNotFoundMessage(body)) return true;
  try {
    const parsed = JSON.parse(body) as { error?: { code?: unknown } };
    return parsed.error?.code === PREVIOUS_RESPONSE_NOT_FOUND_CODE;
  } catch {
    return body.includes(`"code":"${PREVIOUS_RESPONSE_NOT_FOUND_CODE}"`);
  }
}

// Matches both the passive codex wording ("encrypted content could not be
// verified/decrypted/parsed") and the active Responses-proxy wording ("Could
// not decrypt the provided encrypted_content").
function carriesEncryptedReasoningRejection(err: unknown, body: string): boolean {
  const message = err instanceof Error ? err.message : "";
  const haystack = `${body}\n${message}`;
  return (
    /encrypted[ _]content/i.test(haystack) &&
    /could not (be (verified|decrypted|parsed)|(verify|decrypt|parse))/i.test(haystack)
  );
}

const PROVIDER: ApiProvider<"codex-responses"> = {
  id: "codex",
  api: "codex-responses",
  sourceId: "builtin",
  label: providerDisplayName("codex"),
  shortKey: "codex",
};

export const config: ProviderConfig<"codex-responses"> = {
  provider: PROVIDER,
  legacyModels: MODELS,
  auth: Auth,
  signupHint: "ChatGPT OAuth or OpenAI API key — chatgpt.com, platform.openai.com",
  fingerprint,
  translateRequest,
  translateResponse,
  stream: codexStream,
  onCompactionSucceeded: (ctx) => {
    if (
      ctx.subagentLabel !== undefined ||
      ctx.agentOwnerId !== undefined ||
      ctx.isForkChild === true
    ) {
      return;
    }
    advanceWindow(ctx.sessionId);
    resetSessionSocketContinuation(ctx.sessionId);
  },
  // No-summary reasoning turns emit zero ProviderEvents for minutes; the WS/HTTP
  // transport deadline (300s per data frame) owns dead-stream detection, so this
  // content deadline is only a backstop against dead-but-frame-emitting streams.
  contentIdleTimeoutMs: 600_000,
  featureFlags: {
    fastMode: true,
    thinkingSuffix: true,
    supportsImages: true,
    reasoningHeadlines: true,
  },
  voiceConversation: {
    ready: (credentials) => {
      const stored = credentials?.codex;
      return isCodexTokens(stored) && Boolean(stored.accessToken && stored.accountId);
    },
    controls: { speeds: [] },
    speedMode: "fixed",
    spokenVoices: CODEX_SPOKEN_VOICES,
    open: async (opening) =>
      (await import("./conversation/call.ts")).codexConversationProvider(opening),
  },
  defaultModelId: "gpt-6.3-astra",
  fallbackEfforts: {
    levels: ["low", "medium", "high", "xhigh"],
    default: "high",
  },
  deferredOverrides: {
    excludeFromCatalog: [],
    alwaysDeclare: ["WebSearch"],
    emitDeferredReminder: true,
  },
  promptAdapter: codexPromptAdapter,
  recoverableError: (err, ctx, attempt) => {
    if (
      err instanceof CodexWsConnectionLimitError ||
      err instanceof CodexWsPreviousResponseNotFoundError
    ) {
      return { kind: "retry", delayMs: 0, reason: err.message };
    }
    const body = err instanceof ProviderHttpError ? err.body : "";
    if (body.length > 0 && bodyCarriesConnectionLimit(body)) {
      return {
        kind: "retry",
        delayMs: 0,
        reason: WEBSOCKET_CONNECTION_LIMIT_REACHED_MESSAGE,
      };
    }
    if (body.length > 0 && bodyCarriesPreviousResponseNotFound(body)) {
      return {
        kind: "retry",
        delayMs: 0,
        reason: PREVIOUS_RESPONSE_NOT_FOUND_MESSAGE,
      };
    }
    // A replayed reasoning encrypted_content blob was rejected (its chain was
    // broken by a provider switch). Drop encrypted reasoning for the rest of the
    // session and retry once — the rebuilt body omits it. Only the first hit
    // retries; a still-failing turn falls through to a normal failure.
    if (
      carriesEncryptedReasoningRejection(err, body) &&
      markEncryptedReasoningRejected(ctx.sessionId)
    ) {
      return { kind: "retry", delayMs: 0, reason: "dropped stale encrypted reasoning" };
    }
    return classifyProviderError(err, {
      attempt: attempt ?? 1,
      provider: ctx.provider,
      model: ctx.model,
    });
  },
  usageDetails: (ctx) => ({ sourceLabel: codexLaneFacts(codexLaneFor(ctx)).sourceLabel }),
  modelAvailable: (modelId, ctx) => codexSignInModelAvailable(codexSignInForQuestion(ctx), modelId),
  beginLogin: {
    kind: "oauth_pkce",
    begin: codexBeginLogin,
    forms: [codexApiKeyForm],
    extraSignIns: codexExtraSignIns(),
  },
  composeMessages: composeFlatMessages,
  webSearch: searchCodex,
  webSearchReady: chatgptServiceReady,
  imageGenerationReady: chatgptServiceReady,
};
