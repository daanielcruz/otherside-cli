import {
  isSessionSignInStop,
  resolveSessionSignIn,
  signInOverrideRef,
} from "@/engine/accounts/session-sign-in.ts";
import { readyWebSearch } from "@/engine/contract/provider-fields.ts";
import { getProviderConfig, listProviderConfigs } from "@/engine/contract/registry.ts";
import { defaultModelForProvider } from "@/engine/model/catalog.ts";
import { DUCKDUCKGO, parseJobEntry } from "@/engine/model/jobs/jobs.ts";
import {
  type JobResolution,
  type JobWithoutAccount,
  jobProvider,
  jobSignInId,
  resolveJob,
} from "@/engine/model/jobs/resolve.ts";
import type { WebSearchInput, WebSearchPayload } from "@/engine/tools/common.ts";
import { searchDuckDuckGo } from "@/engine/tools/duckduckgo.ts";
import { loadConfigSync, type UserConfig } from "@/kernel/config/config.ts";
import {
  type ProviderId,
  type ProviderModelRoute,
  providerDisplayName,
} from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { WebSearchFallbackSelection } from "@/kernel/std/types/search.ts";
import {
  type CredentialsBundle,
  hasConfiguredProviderCredential,
  loadAll,
} from "@/kernel/storage/credentials.ts";

export function webSearchFallbackLabel(selection: WebSearchFallbackSelection): string {
  if (selection === "duckduckgo") return "DuckDuckGo";
  if (selection === "antigravity") return "Google / Gemini Grounding";
  return providerDisplayName(selection);
}

export function configuredWebSearchProviders(credentials: CredentialsBundle | null): ProviderId[] {
  return listProviderConfigs()
    .filter(
      (config) =>
        readyWebSearch(config, null) !== undefined &&
        hasConfiguredProviderCredential(credentials, config.provider.id),
    )
    .map((config) => config.provider.id)
    .sort((left, right) =>
      webSearchFallbackLabel(left).localeCompare(webSearchFallbackLabel(right)),
    );
}

interface SearchProgress {
  /** Accounts that already refused this search. */
  refused: readonly JobWithoutAccount[];
  /** The session that asked first; a retry's own route is the provider that just refused. */
  session: ProviderModelRoute;
}

/** What a search has been through, by the context its current provider was called with. */
const searchProgress = new WeakMap<RequestContext, SearchProgress>();

function normalizeWithout(
  without: JobWithoutAccount | readonly JobWithoutAccount[] | undefined,
): JobWithoutAccount[] {
  if (without === undefined) return [];
  return Array.isArray(without) ? [...without] : [without as JobWithoutAccount];
}

function searchJob(
  session: RequestContext,
  config: UserConfig,
  credentials: CredentialsBundle | null,
  without: readonly JobWithoutAccount[],
): JobResolution {
  return resolveJob("webSearch", {
    session: searchProgress.get(session)?.session ?? session,
    sessionId: session.sessionId,
    config,
    credentials,
    ...(without.length > 0 ? { without } : {}),
  });
}

/**
 * The resolution an empty sign-in already settles: the choice used needs no account, and
 * every choice before it cannot search whatever is signed in.
 */
function settledWithoutAccounts(resolution: JobResolution): boolean {
  const { lines, uses } = resolution;
  if (uses >= 0 && lines[uses]?.status !== "ready") return false;
  return lines.slice(0, uses < 0 ? lines.length : uses).every((line) => line.status === "cannot");
}

/**
 * Who searches for a session: its own provider, another provider, or DuckDuckGo, or why
 * no one can.
 */
export function webSearchTarget(
  resolution: JobResolution,
  session: ProviderModelRoute,
): "session" | typeof DUCKDUCKGO | ProviderId | Error {
  const provider = jobProvider(resolution);
  if (provider === null) {
    const unable = resolution.lines.find(
      (line) => !line.follows && line.status === "cannot" && !line.refused,
    );
    const unableProvider = unable ? parseJobEntry(unable.entry)?.provider : undefined;
    return unableProvider
      ? new Error(
          `${webSearchFallbackLabel(unableProvider)} does not provide WebSearch. Choose another fallback in /config.`,
        )
      : DUCKDUCKGO;
  }
  if (resolution.lines[resolution.uses]?.status === "signedOut")
    return new Error(
      `${webSearchFallbackLabel(provider)} WebSearch fallback is not connected. Connect it with /login or choose DuckDuckGo in /config.`,
    );
  return provider === session.provider ? "session" : provider;
}

/**
 * Searches with whoever the web search job names for the session, never with `without`.
 * The accounts are read only when a choice that needs one could be the one used.
 */
export async function searchFor(
  input: WebSearchInput,
  ctx: RequestContext,
  without?: JobWithoutAccount | readonly JobWithoutAccount[],
): Promise<WebSearchPayload> {
  ctx.abortSignal?.throwIfAborted();
  const withoutList = normalizeWithout(without);
  const config = loadConfigSync();
  let resolution = searchJob(ctx, config, null, withoutList);
  if (!settledWithoutAccounts(resolution)) {
    const credentials = await loadAll();
    ctx.abortSignal?.throwIfAborted();
    resolution = searchJob(ctx, config, credentials, withoutList);
  }
  const target = webSearchTarget(resolution, ctx);
  if (target instanceof Error) throw target;
  if (target === DUCKDUCKGO) return searchDuckDuckGo(input, ctx);
  // The refused account's override never carries over to the next choice.
  const signIn = {
    signInOverride: undefined,
    ...signInOverrideRef(target === "session" ? ctx.provider : target, jobSignInId(resolution)),
  };
  const provider = target === "session" ? ctx.provider : target;
  const searchCtx: RequestContext =
    target === "session"
      ? { ...ctx, ...signIn }
      : {
          ...ctx,
          provider,
          model: defaultModelForProvider(provider),
          ...signIn,
        };
  searchProgress.set(searchCtx, {
    refused: withoutList,
    session: searchProgress.get(ctx)?.session ?? { provider: ctx.provider, model: ctx.model },
  });
  const search = readyWebSearch(getProviderConfig(provider), searchCtx);
  if (typeof search !== "function")
    throw new Error(`${webSearchFallbackLabel(provider)} does not provide WebSearch.`);
  if (target === "session") return search(input, searchCtx);
  return search({ ...input, fallbackFor: ctx.provider }, searchCtx);
}

/** A search the session's own provider could not make. */
export function searchFallback(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  let signInId: string | null = null;
  try {
    const resolved = resolveSessionSignIn(ctx, ctx.provider);
    signInId = resolved.kind === "extra" ? resolved.entry.id : null;
  } catch (error) {
    if (!isSessionSignInStop(error)) throw error;
    signInId = error.signIn;
  }
  const previous = searchProgress.get(ctx)?.refused ?? [];
  const nextWithout: JobWithoutAccount[] = [...previous, { provider: ctx.provider, signInId }];
  return searchFor(input, ctx, nextWithout);
}
