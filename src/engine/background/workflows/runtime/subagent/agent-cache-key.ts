import { createHash } from "node:crypto";
import {
  readAgentOptions,
  WORKFLOW_AGENT_CACHE_KEYS,
  WORKFLOW_AGENT_IDENTITY_KEYS,
} from "./agent-options.ts";

const AGENT_CACHE_KEY_VERSION = "v5";

// v5 keys hash the name of the routing mode their run used, as earlier builds
// called the Multi-provider off and on states.
export const LEGACY_ROUTE_MODES = ["disabled", "default"] as const;
export type LegacyRouteMode = (typeof LEGACY_ROUTE_MODES)[number];

export function legacyRouteMode(multiProvider: boolean): LegacyRouteMode {
  return multiProvider ? "default" : "disabled";
}
const CACHE_KEY_PARTICIPATING_KEYS = WORKFLOW_AGENT_CACHE_KEYS;

function canonicalizeValue(value: unknown): unknown {
  if (typeof value === "function") return undefined;
  if (Array.isArray(value)) {
    const length = Number.isSafeInteger(value.length) ? value.length : 0;
    const result: unknown[] = [];
    for (let i = 0; i < length; i++) {
      result.push(canonicalizeValue(value[i]));
    }
    return result;
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    const keys = Object.keys(value)
      .filter((k) => k !== "__proto__")
      .sort();
    for (const key of keys) {
      const child = canonicalizeValue(Object(value)[key]);
      if (child !== undefined) sorted[key] = child;
    }
    return sorted;
  }
  return value;
}

export function normalizeAgentCacheKeyOptions(options: unknown): string {
  if (!options) return "{}";
  if (typeof options !== "object" || Array.isArray(options)) return "{}";
  const picked: Record<string, unknown> = {};
  for (const key of CACHE_KEY_PARTICIPATING_KEYS) {
    const val = Object(options)[key];
    if (val === undefined || typeof val === "function") continue;
    const canon = canonicalizeValue(val);
    if (canon !== undefined) picked[key] = canon;
  }
  return JSON.stringify(canonicalizeValue(picked));
}

function computeAgentCacheDigest(
  prompt: string,
  options: unknown,
  identity: string,
  routeMode: LegacyRouteMode,
): string {
  return createHash("sha256")
    .update(identity)
    .update("\0")
    .update(routeMode)
    .update("\0")
    .update(prompt)
    .update("\0")
    .update(normalizeAgentCacheKeyOptions(options))
    .digest("hex");
}

export function deriveLegacyAgentCacheKey(
  prompt: string,
  options: unknown,
  structuralPath: string,
  prevKey: string,
  routeMode: LegacyRouteMode = "disabled",
): string {
  const identity = `${structuralPath}\0${prevKey}`;
  return `${AGENT_CACHE_KEY_VERSION}:${computeAgentCacheDigest(prompt, options, identity, routeMode)}`;
}

export function agentInputFingerprint(
  prompt: string,
  options: unknown,
  toolProfile?: unknown,
): string {
  const opts = readAgentOptions(options);
  const semantic = {
    ...Object.fromEntries(WORKFLOW_AGENT_IDENTITY_KEYS.map((key) => [key, opts[key]])),
    toolProfile,
    ...(opts.routeIdentity
      ? {
          route: {
            provider: opts.provider,
            model: opts.model,
            effort: opts.effort,
          },
        }
      : {}),
  };
  return createHash("sha256")
    .update(prompt)
    .update("\0")
    .update(JSON.stringify(canonicalizeValue(semantic)))
    .digest("hex");
}

export function deriveAgentCacheKey(
  prompt: string,
  options: unknown,
  structuralPath: string,
  _prevKey = "",
  toolProfile?: unknown,
): string {
  return `v6:${createHash("sha256")
    .update(structuralPath)
    .update("\0")
    .update(agentInputFingerprint(prompt, options, toolProfile))
    .digest("hex")}`;
}
