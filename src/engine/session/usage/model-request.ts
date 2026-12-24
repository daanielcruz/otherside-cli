import type { MessageUsageSnapshot } from "@/kernel/std/types/message.ts";

interface ModelRequestFacts {
  at: number;
  cacheTtl: "5m" | "1h" | null;
  usage: Partial<MessageUsageSnapshot>;
}

const requests = new Map<string, ModelRequestFacts>();

/** Called only for the main conversation's constructed model requests. */
export function beginMainModelRequest(
  sessionId: string,
  body: unknown,
  at = Date.now(),
): (usage: Partial<MessageUsageSnapshot>) => void {
  const facts: ModelRequestFacts = { at, cacheTtl: requestCacheTtl(body), usage: {} };
  requests.set(sessionId, facts);
  return (usage) => {
    Object.assign(facts.usage, usage);
  };
}

export function mainModelRequestFacts(
  sessionId: string,
): { at: number; cacheTtl: "5m" | "1h" | null; contextTokens: number } | null {
  const facts = requests.get(sessionId);
  if (!facts) return null;
  const usage = facts.usage;
  const contextTokens =
    usage.contextTokens ??
    (usage.inputTokens ?? 0) +
      (usage.cacheReadInputTokens ?? 0) +
      (usage.cacheCreationInputTokens ?? 0) +
      (usage.outputTokens ?? 0);
  return { at: facts.at, cacheTtl: facts.cacheTtl, contextTokens };
}

function requestCacheTtl(body: unknown): "5m" | "1h" | null {
  let ttl: "5m" | "1h" | null = null;
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (typeof value !== "object" || value === null || seen.has(value)) return;
    seen.add(value);
    if ("cache_control" in value) {
      const control = value.cache_control;
      if (
        typeof control === "object" &&
        control !== null &&
        "type" in control &&
        control.type === "ephemeral"
      ) {
        const duration = "ttl" in control ? control.ttl : "5m";
        if (duration === "1h") ttl = "1h";
        else if (duration === "5m" && ttl === null) ttl = "5m";
      }
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(body);
  return ttl;
}
