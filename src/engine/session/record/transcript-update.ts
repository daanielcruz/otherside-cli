import type { NestedToolCall } from "@/engine/session/record/schema.ts";
import type { NestedToolEntry, TranscriptEntry } from "@/engine/session/record/types.ts";
import {
  type AgentRunRoute,
  type ProviderId,
  type ProviderModelRoute,
  resolveModelRoute,
} from "@/kernel/std/types/provider-ids.ts";

export function agentRouteFields({ provider, model, signInId }: AgentRunRoute) {
  return {
    agentRoute: { provider, model },
    agentProvider: provider,
    agentModel: model,
    ...(signInId !== undefined ? { agentSignInId: signInId } : {}),
  };
}

export interface AgentIdentity {
  model?: string | undefined;
  provider?: ProviderId | undefined;
  route?: ProviderModelRoute | undefined;
  signInId?: string | null | undefined;
  name?: string | undefined;
}

export function applyAgentIdentityToTranscript(
  entries: readonly TranscriptEntry[],
  callId: string,
  identity: AgentIdentity,
): readonly TranscriptEntry[] {
  const runningId = `t_${callId}`;
  const backgroundedId = `b_${callId}`;
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.id !== runningId && entry.id !== backgroundedId) return entry;
    let updated = entry;
    const route = resolveModelRoute(identity);
    if (route !== undefined) {
      if (
        entry.agentRoute?.provider !== route.provider ||
        entry.agentRoute?.model !== route.model ||
        entry.agentModel !== route.model ||
        entry.agentProvider !== route.provider ||
        entry.agentSignInId !== identity.signInId
      ) {
        updated = { ...entry, ...agentRouteFields({ ...route, signInId: identity.signInId }) };
        if (identity.signInId === undefined) delete updated.agentSignInId;
      }
    } else if (
      (identity.model !== undefined && entry.agentModel !== identity.model) ||
      (identity.provider !== undefined && entry.agentProvider !== identity.provider)
    ) {
      updated = { ...entry };
      delete updated.agentRoute;
      delete updated.agentSignInId;
      delete updated.agentProvider;
      delete updated.agentModel;
      if (identity.model !== undefined) updated.agentModel = identity.model;
      if (identity.provider !== undefined) updated.agentProvider = identity.provider;
    }
    if (identity.name !== undefined) {
      const text = withResolvedSubagentType(updated.text, identity.name);
      if (text !== null) updated = { ...updated, text };
    }
    if (updated !== entry) changed = true;
    return updated;
  });
  return changed ? next : entries;
}

/**
 * Resolves a tool's row in place. The resolution is built from the result alone, so
 * what only the running row knew carries over: the call's input text, and the calls
 * an agent made under it, settled.
 */
export function resolveToolCompletion(
  entries: readonly TranscriptEntry[],
  input: {
    readonly runningId: string;
    readonly backgroundedId: string;
    readonly resolved: TranscriptEntry;
  },
): readonly TranscriptEntry[] {
  const index = entries.findIndex(
    (entry) => entry.id === input.runningId || entry.id === input.backgroundedId,
  );
  const running = entries[index];
  if (running === undefined) return [...entries, input.resolved];
  const nested = nestedEntriesOf(nestedCallsOfRow(running));
  const { resolved } = input;
  const runningRoute = resolveModelRoute({
    route: running.agentRoute,
    provider: running.agentProvider,
    model: running.agentModel,
  });
  const keepRoute = !resolved.agentRoute && !resolved.agentProvider && !resolved.agentModel;
  const next = [...entries];
  next[index] = {
    ...(keepRoute && runningRoute
      ? agentRouteFields({ ...runningRoute, signInId: running.agentSignInId })
      : {}),
    ...resolved,
    ...(resolved.input === undefined ? { input: running.text } : {}),
    ...(resolved.nested === undefined && nested.length > 0 ? { nested } : {}),
  };
  return next;
}

/**
 * The calls an agent made under the running tool row `runningId`, as the row lists
 * them: the result record keeps them, so a resumed row lists the same calls.
 */
export function nestedCallsOf(
  entries: readonly TranscriptEntry[],
  runningId: string,
): NestedToolCall[] {
  const running = entries.find((entry) => entry.id === runningId);
  return running === undefined ? [] : nestedCallsOfRow(running);
}

/** Rows for calls an agent made, each one finished. */
export function nestedEntriesOf(calls: readonly NestedToolCall[]): NestedToolEntry[] {
  return calls.map((call) => ({ ...call, running: false }));
}

function nestedCallsOfRow(row: TranscriptEntry): NestedToolCall[] {
  return (row.nested ?? []).map(({ toolName, args, mcpIdentity }) => ({
    toolName,
    args,
    ...(mcpIdentity !== undefined ? { mcpIdentity } : {}),
  }));
}

export function rewriteClearedToolResults(
  entries: readonly TranscriptEntry[],
  clearedToolUseIds: ReadonlySet<string>,
  clearedMessage: string,
): readonly TranscriptEntry[] {
  return entries.map((entry) => {
    if (entry.kind !== "tool" || !entry.id.startsWith("r_")) return entry;
    if (!clearedToolUseIds.has(entry.id.slice(2))) return entry;
    return { ...entry, text: clearedMessage };
  });
}

// A launch that names no subagent_type carries none in its input args; the resolved
// name only exists in runtime events. Stamp it into the entry's args text so
// the header keeps the name across backgrounding and resume. Explicit types
// (named agents, "fork") are never overwritten.
function withResolvedSubagentType(text: string, name: string): string | null {
  if (!text.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const existing = record.subagent_type;
  if (typeof existing === "string" && existing.length > 0 && existing !== "general-purpose") {
    return null;
  }
  return JSON.stringify({ ...record, subagent_type: name });
}
