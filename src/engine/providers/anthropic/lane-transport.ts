import type {
  ProviderConfig,
  ProviderServiceContext,
  UsageDetails,
} from "@/engine/contract/types.ts";
import type { FailureTextInput } from "@/engine/providers/anthropic/error-text.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

type AnthropicConfig = ProviderConfig<"anthropic-messages">;
type Member<K extends keyof AnthropicConfig> = NonNullable<AnthropicConfig[K]>;

/** Everything about an Anthropic request that depends on where the sign-in sends it. */
export interface LaneTransport {
  readonly fingerprint: Member<"fingerprint">;
  readonly translateRequest: Member<"translateRequest">;
  readonly translateResponse: Member<"translateResponse">;
  readonly stream: Member<"stream">;
  readonly recoverableError: Member<"recoverableError">;
  readonly createRequestRecovery?: Member<"createRequestRecovery">;
  readonly retryBudget?: Member<"retryBudget">;
  readonly webSearch?: Member<"webSearch">;
  readonly usageDetails: UsageDetails;
  readonly composeMessages: Member<"composeMessages">;
  readonly applyTrailingCacheControl?: Member<"applyTrailingCacheControl">;
  readonly composeForkSystem: Member<"composeForkSystem">;
  readonly composeForkUserBlock: Member<"composeForkUserBlock">;
  readonly modelAvailable: Member<"modelAvailable">;
  readonly streamEmitsKeepalive: boolean;
  readonly contentIdleTimeoutMs?: number;
  readonly failureText: (input: FailureTextInput) => string;
}

export type LaneDispatchedConfig = Required<
  Pick<AnthropicConfig, Exclude<keyof LaneTransport, "failureText"> | "webSearchReady">
>;

/**
 * Provider fields that answer from the transport `transport` gives for the
 * request they are read for; `null` asks with no request in hand. A request is
 * sent, read and judged by the transport that built it, found by its body or,
 * when a caller copied the body, by its context: a sign-in change between
 * building and sending never posts one lane's body to the other.
 */
export function dispatchToLane(
  transport: (ctx: ProviderServiceContext | null) => LaneTransport,
): LaneDispatchedConfig {
  const builtBy = new WeakMap<object, LaneTransport>();
  const pin = (key: unknown, builder: LaneTransport): void => {
    if (typeof key === "object" && key !== null) builtBy.set(key, builder);
  };
  const builderOf = (ctx: RequestContext, ...keys: unknown[]): LaneTransport => {
    for (const key of [...keys, ctx]) {
      const builder = typeof key === "object" && key !== null ? builtBy.get(key) : undefined;
      if (builder) return builder;
    }
    return transport(ctx);
  };
  return {
    fingerprint: (ctx) => transport(ctx).fingerprint(ctx),
    translateRequest: (ctx, messages, tools) => {
      const builder = transport(ctx);
      const body = builder.translateRequest(ctx, messages, tools);
      pin(body, builder);
      pin(ctx, builder);
      return body;
    },
    translateResponse: (raw, request) =>
      builderOf(request.ctx, request.body).translateResponse(raw, request),
    stream: (ctx, body, signal) => builderOf(ctx, body).stream(ctx, body, signal),
    recoverableError: (err, ctx, attempt) => builderOf(ctx).recoverableError(err, ctx, attempt),
    createRequestRecovery: (ctx) => {
      const recovery = transport(ctx).createRequestRecovery?.(ctx);
      if (!recovery) return undefined;
      return {
        ...recovery,
        prepare: (body) => {
          const prepared = recovery.prepare(body);
          pin(prepared, builderOf(ctx, body));
          return prepared;
        },
      };
    },
    retryBudget: (ctx) => transport(ctx).retryBudget?.(ctx),
    webSearch: (input, ctx) => {
      const search = transport(ctx).webSearch;
      if (!search) throw new Error("WebSearch is not available for this Anthropic sign-in.");
      return search(input, ctx);
    },
    webSearchReady: (ctx) => transport(ctx).webSearch !== undefined,
    usageDetails: (ctx) => transport(ctx).usageDetails,
    composeMessages: (harness, history, ctx) =>
      transport(ctx).composeMessages(harness, history, ctx),
    applyTrailingCacheControl: (messages, ctx) =>
      transport(ctx).applyTrailingCacheControl?.(messages, ctx) ?? messages,
    composeForkSystem: (input, ctx) => transport(ctx).composeForkSystem(input, ctx),
    composeForkUserBlock: (prompt, ctx) => transport(ctx).composeForkUserBlock(prompt, ctx),
    modelAvailable: (modelId, ctx) => transport(ctx).modelAvailable(modelId, ctx),
    streamEmitsKeepalive: (ctx) => transport(ctx).streamEmitsKeepalive,
    contentIdleTimeoutMs: (ctx) => transport(ctx).contentIdleTimeoutMs,
  };
}
