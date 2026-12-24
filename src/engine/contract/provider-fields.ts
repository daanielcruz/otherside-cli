import type {
  ProviderConfig,
  ProviderServiceContext,
  ProviderValue,
  RequestValue,
  UsageDetails,
} from "@/engine/contract/types.ts";
import type { Api } from "@/engine/translator/dispatch/types.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export function currentValue<T>(value: ProviderValue<T>, ctx: RequestContext | null): T {
  return typeof value === "function" ? (value as (ctx: RequestContext | null) => T)(ctx) : value;
}

function requestValue<T>(value: RequestValue<T> | undefined, ctx: RequestContext): T | undefined {
  return typeof value === "function" ? (value as (ctx: RequestContext) => T)(ctx) : value;
}

export function providerEmitsKeepalive<A extends Api>(
  config: ProviderConfig<A> | undefined,
  ctx: RequestContext,
): boolean {
  return requestValue(config?.streamEmitsKeepalive, ctx) === true;
}

export function providerContentIdleTimeoutMs<A extends Api>(
  config: ProviderConfig<A>,
  ctx: RequestContext,
): number | undefined {
  return requestValue(config.contentIdleTimeoutMs, ctx);
}

/** `ctx` is null for a page about the provider's standard sign-in, with no request. */
export function providerUsageDetails<A extends Api>(
  config: ProviderConfig<A> | undefined,
  ctx: RequestContext | null,
): UsageDetails | undefined {
  return currentValue(config?.usageDetails, ctx);
}

/**
 * The provider's own search, when it has one that can serve a search now for
 * `ctx`; null asks for a listing with no request, about the standard sign-in.
 */
export function readyWebSearch<A extends Api>(
  config: ProviderConfig<A> | undefined,
  ctx: ProviderServiceContext | null,
): ProviderConfig<A>["webSearch"] {
  if (!config?.webSearch || config.webSearchReady?.(ctx) === false) return undefined;
  return config.webSearch;
}
