import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import type { AudioAnalysisCapability } from "@/engine/contract/audio-analysis.ts";
import type { AuthStrategy } from "@/engine/contract/auth.ts";
import type { FallbackEfforts, ProviderFeatureFlags } from "@/engine/contract/feature-flags.ts";
import type { LoginFlow } from "@/engine/contract/login.ts";
import type { ProviderPromptAdapter } from "@/engine/contract/prompt-adapter.ts";
import type { UsageResetCapability } from "@/engine/contract/usage-resets.ts";
import type { VoiceConversationCapability } from "@/engine/contract/voice-conversation.ts";
import type { WireFingerprint } from "@/engine/contract/wire-fingerprint.ts";
import type { ModelEntry } from "@/engine/model/catalog.ts";
import type { Model } from "@/engine/model/types.ts";
import type { WebSearchInput, WebSearchPayload } from "@/engine/tools/common.ts";
import type { DeferredOverrides } from "@/engine/tools/deferred-overrides.ts";
import type { Api } from "@/engine/translator/dispatch/types.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";

export interface ProviderServiceContext extends SessionSignInRef {
  credentials?: CredentialsBundle | null;
}

/** A provider field that is either fixed or answered for the request it is read for. */
export type RequestValue<T> = T | ((ctx: RequestContext) => T);

/**
 * A provider field that is either fixed or answered for a request; `null` asks
 * with no request in hand, about the provider's standard sign-in.
 */
export type ProviderValue<T> = T | ((ctx: RequestContext | null) => T);

export interface UsageDetails {
  sourceLabel: string;
  hasPlanPanel?: boolean;
}

export type { AuthCredentials, AuthStrategy } from "@/engine/contract/auth.ts";
export type { WireFingerprint } from "@/engine/contract/wire-fingerprint.ts";

export type RetryDecision =
  | {
      kind: "retry";
      delayMs?: number;
      reason?: string;
      notice?: string;
      /**
       * Attempts this failure may use in all, when the provider bounds it below
       * the shared budget. Running out ends the request exactly as the shared
       * budget would: a throttle keeps its cooldown and fallback.
       */
      maxAttempts?: number;
    }
  | {
      kind: "fail";
      reason: string;
      /** What the failure means; read from the error itself when the provider does not say. */
      failure?: RequestFailure;
      userMessage?: string;
      quotaExhausted?: boolean;
      quotaResetEpochMs?: number | null;
    };

/** The request a provider stream answers: its context and the body that was sent. */
export interface ProviderRequest {
  readonly ctx: RequestContext;
  readonly body: unknown;
  finalizeResponseError?: (error: unknown) => AsyncIterable<ProviderEvent>;
}

export interface RetryBudget {
  maxAttempts: number;
  maxElapsedMs: number;
}

export interface RequestBuildOptions {
  eagerTools?: boolean;
}

export interface RequestRecovery {
  buildOptions?(): RequestBuildOptions;
  prepare(body: unknown): unknown;
  recover(input: {
    error: unknown;
    body: unknown;
    retrying: boolean;
  }): "repair" | "fallback" | null;
}

export interface ProviderStreamAttempt {
  readonly events: AsyncIterable<ProviderEvent>;
  abort(reason: unknown): void;
}

export type ApiProviderSourceId = "builtin" | "user" | "extension";

export interface ApiProvider<A extends Api> {
  readonly id: ProviderId;
  readonly api: A;
  readonly sourceId: ApiProviderSourceId;
  readonly label: string;
  readonly shortKey: string;
}

export interface ProviderAuthSnapshot {
  raw: unknown;
}

type TurnEndHook = (outcome: { completed: boolean }) => void;

export interface ProviderConfig<A extends Api> {
  readonly provider: ApiProvider<A>;
  readonly models?: readonly Model<A>[];
  readonly legacyModels?: readonly ModelEntry[] | (() => readonly ModelEntry[]);
  readonly runtimeModel?: (id: string, source: "lookup" | "explicit") => ModelEntry | undefined;
  readonly asyncFactory?: (deps: ProviderFactoryDeps) => Promise<readonly Model<A>[]>;
  readonly modifyModels?: (
    models: readonly Model<A>[],
    auth: ProviderAuthSnapshot,
  ) => readonly Model<A>[];

  readonly auth?: AuthStrategy;
  readonly signupHint?: string;
  readonly featureFlags?: ProviderFeatureFlags;
  /** `ctx` is the request the model would serve, or null for a listing with no request. */
  readonly modelAvailable?: (modelId: string, ctx: RequestContext | null) => boolean;
  readonly defaultModelId?: string | (() => string);
  readonly fallbackEfforts?: FallbackEfforts;
  readonly allowsCustomModel?: boolean;
  readonly fingerprint?: (ctx: RequestContext) => WireFingerprint;
  readonly translateRequest?: (
    ctx: RequestContext,
    messages: Message[],
    tools: unknown[],
  ) => unknown;
  readonly translateResponse?: (
    raw: AsyncIterable<Uint8Array>,
    request: ProviderRequest,
  ) => AsyncIterable<TranslatedEvent>;
  readonly stream?: (
    ctx: RequestContext,
    body: unknown,
    signal: AbortSignal,
  ) => AsyncIterable<Uint8Array>;
  readonly deferredOverrides?: DeferredOverrides;
  readonly promptAdapter?: ProviderPromptAdapter;
  readonly recoverableError?: (
    err: unknown,
    ctx: RequestContext,
    attempt?: number,
  ) => RetryDecision;
  readonly createRequestRecovery?: (ctx: RequestContext) => RequestRecovery | undefined;
  readonly retryBudget?: (ctx: RequestContext) => RetryBudget | undefined;
  readonly getResumeBody?: (ctx: RequestContext, originalBody: unknown) => unknown | null;
  readonly webSearch?: (input: WebSearchInput, ctx: RequestContext) => Promise<WebSearchPayload>;
  /** Whether `webSearch` can serve a search now; absent means it always can. */
  readonly webSearchReady?: (ctx: ProviderServiceContext | null) => boolean;
  readonly hostedSearchOnly?: boolean;
  readonly imageGenerationReady?: (ctx: ProviderServiceContext) => boolean;
  readonly audioAnalysis?: AudioAnalysisCapability;
  readonly voiceConversation?: VoiceConversationCapability;
  readonly usageResets?: UsageResetCapability;
  readonly usageDetails?: ProviderValue<UsageDetails>;
  readonly beginLogin?: LoginFlow;
  /** Best-effort server-side revocation before a stored credential is cleared on logout. */
  readonly revokeCredential?: (credential: unknown) => Promise<void>;
  readonly composeMessages?: (
    harness: ComposedHarness,
    history: Message[],
    ctx: RequestContext,
  ) => Message[];
  readonly applyTrailingCacheControl?: (messages: Message[], ctx: RequestContext) => Message[];
  readonly composeForkSystem?: (input: ForkSystemInput, ctx: RequestContext) => ContentBlock[];
  readonly composeForkUserBlock?: (prompt: string, ctx: RequestContext) => ContentBlock;
  readonly onCompactionSucceeded?: (ctx: RequestContext) => void;
  /** Runs once a turn on this provider has ended, whatever ended it. */
  readonly onTurnEnd?: TurnEndHook;
  readonly streamEmitsKeepalive?: RequestValue<boolean>;
  // Content-progress deadline override for providers whose healthy streams can stay event-silent longer than the default (they must carry their own transport-level stall protection).
  readonly contentIdleTimeoutMs?: RequestValue<number | undefined>;
}

export interface ForkSystemInput {
  name: string;
  body: string;
  firstPrompt: string;
  previousRequestId?: string;
  /** Folded notes + runtime environment tail for the single cached block. */
  envTail?: string;
}

export interface ProviderFactoryDeps {
  credentials: unknown;
}

export interface Provider {
  readonly id: ProviderId;
  readonly auth: AuthStrategy;
  readonly label: string;
  readonly shortKey: string;
  readonly signupHint?: string;

  featureFlags(): ProviderFeatureFlags;
  modelAvailable(modelId: string, ctx: RequestContext | null): boolean;
  defaultModelId(): string;
  fallbackEfforts(): FallbackEfforts;
  allowsCustomModel(): boolean;

  fingerprint(ctx: RequestContext): WireFingerprint;
  injectHeaders(ctx: RequestContext): Record<string, string>;

  translateRequest(ctx: RequestContext, messages: Message[], tools: unknown[]): unknown;
  startStreamAttempt(ctx: RequestContext, body: unknown): ProviderStreamAttempt;
  createRequestRecovery?(ctx: RequestContext): RequestRecovery | undefined;
  retryBudget?(ctx: RequestContext): RetryBudget | undefined;
  getResumeBody?(ctx: RequestContext, originalBody: unknown): unknown | null;

  defaultModels(): ModelEntry[];
  deferredOverrides(): DeferredOverrides;
  promptAdapter(): ProviderPromptAdapter;
  recoverableError(err: unknown, ctx: RequestContext, attempt?: number): RetryDecision;

  webSearch?(input: WebSearchInput, ctx: RequestContext): Promise<WebSearchPayload>;
  usageDetails?(ctx: RequestContext | null): UsageDetails;
  beginLogin(): LoginFlow;
  composeForkSystem(input: ForkSystemInput, ctx: RequestContext): ContentBlock[];
  composeForkUserBlock(prompt: string, ctx: RequestContext): ContentBlock;
  composeMessages(harness: ComposedHarness, history: Message[], ctx: RequestContext): Message[];
  applyTrailingCacheControl?(messages: Message[], ctx: RequestContext): Message[];
  onCompactionSucceeded?(ctx: RequestContext): void;
  onTurnEnd?: TurnEndHook;
}
