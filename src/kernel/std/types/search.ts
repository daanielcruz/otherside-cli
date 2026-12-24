import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";

export type WebSearchFallbackSelection = "duckduckgo" | ProviderId;

export function isWebSearchFallbackSelection(value: unknown): value is WebSearchFallbackSelection {
  return value === "duckduckgo" || isProviderId(value);
}

export const HOSTED_SEARCH_SOURCES = ["web", "x"] as const;
export type HostedSearchSource = (typeof HOSTED_SEARCH_SOURCES)[number];

export function isHostedSearchSource(value: unknown): value is HostedSearchSource {
  return HOSTED_SEARCH_SOURCES.some((source) => source === value);
}

export interface HostedSearchSettings {
  web?:
    | {
        allowedDomains?: string[] | undefined;
        excludedDomains?: string[] | undefined;
      }
    | undefined;
  x?:
    | {
        /** Inclusive, at 00:00 UTC. */
        fromDate?: string | undefined;
        /** Exclusive, at 00:00 UTC. */
        toDate?: string | undefined;
      }
    | undefined;
}
