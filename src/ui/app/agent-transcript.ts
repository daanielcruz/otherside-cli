import * as bgControllers from "@/engine/background/tasks/background-controllers.ts";
import { agentRouteFields } from "@/engine/session/record/transcript-update.ts";
import { isMcpToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import type { BackgroundMoveCause } from "@/kernel/std/types/events.ts";
import {
  type AgentRunRoute,
  isProviderId,
  resolveModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import type { StateSetter } from "@/kernel/std/types/state.ts";
import { formatToolInput } from "@/ui/transcript/records/entry-builders.ts";
import type { NestedToolEntry, TranscriptEntry } from "@/ui/transcript/types";

export interface AgentTranscriptDeps {
  setTranscript: StateSetter<readonly TranscriptEntry[]>;
  agentModelByCallIdRef: { current: Map<string, AgentRunRoute> };
}

const MAX_RETAINED_NESTED_TOOL_ENTRIES = 24;

export interface AgentTranscriptHelpers {
  agentBlockText: (toolName: string, callId: string, input: unknown) => string;
  setAgentNested: (
    callId: string,
    mutator: (entries: NestedToolEntry[]) => NestedToolEntry[],
  ) => void;
  setAgentBackgrounded: (callId: string, route?: AgentRunRoute) => void;
  backgroundCurrentAgent: (cause?: BackgroundMoveCause) => boolean;
}

function trimNestedEntries(entries: NestedToolEntry[]): NestedToolEntry[] {
  if (entries.length <= MAX_RETAINED_NESTED_TOOL_ENTRIES) return entries;
  const keep = new Set<number>();
  for (let i = 0; i < entries.length; i++) {
    if (entries[i]?.running) keep.add(i);
  }
  for (let i = entries.length - 1; i >= 0 && keep.size < MAX_RETAINED_NESTED_TOOL_ENTRIES; i--) {
    keep.add(i);
  }
  if (keep.size === entries.length) return entries;
  return entries.filter((_, index) => keep.has(index));
}

export function createAgentTranscriptHelpers(deps: AgentTranscriptDeps): AgentTranscriptHelpers {
  const { setTranscript, agentModelByCallIdRef } = deps;

  const agentBlockText = (toolName: string, _callId: string, input: unknown): string => {
    if (toolName !== "Agent") return formatToolInput(input);
    return formatToolInput(input);
  };

  const setAgentNested = (
    callId: string,
    mutator: (entries: NestedToolEntry[]) => NestedToolEntry[],
  ): void => {
    const id = `t_${callId}`;
    setTranscript((t) => {
      const idx = t.findIndex((entry) => entry.id === id);
      if (idx === -1) return t;
      const out = [...t];
      const existing = out[idx];
      if (!existing) return t;
      const nextNested = trimNestedEntries(mutator(existing.nested ?? []));
      out[idx] = { ...existing, nested: nextNested };
      return out;
    });
  };

  const setAgentBackgrounded = (callId: string, route?: AgentRunRoute): void => {
    const startId = `t_${callId}`;
    const settledId = `b_${callId}`;
    setTranscript((t) => {
      const idx = t.findIndex((entry) => entry.id === startId);
      if (idx === -1) return t;
      const out = [...t];
      const existing = out[idx];
      if (!existing) return t;
      const toolTitle = existing.title ?? "Agent";
      // A moved MCP call answers its turn with a result of its own, and that
      // result is what marks its row as running in the background.
      if (isMcpToolName(toolTitle)) return t;
      let inputObj: unknown = {};
      if (existing.text.startsWith("{")) {
        try {
          inputObj = JSON.parse(existing.text);
        } catch {}
      }
      const inputRecord = inputObj as Record<string, unknown>;
      const description =
        typeof inputRecord.description === "string" ? inputRecord.description : undefined;
      // The handoff replaces the arguments. Preserve a complete pin until the fork starts,
      // but never pair half a requested route with half a resolved one.
      const pinnedModel = typeof inputRecord.model === "string" ? inputRecord.model : undefined;
      const pinnedProvider =
        typeof inputRecord.provider === "string" && isProviderId(inputRecord.provider)
          ? inputRecord.provider
          : undefined;
      const resolved =
        route ??
        resolveModelRoute({
          route: existing.agentRoute,
          provider: existing.agentProvider,
          model: existing.agentModel,
        });
      const signInId = route === undefined ? existing.agentSignInId : route.signInId;
      const identity = resolved
        ? agentRouteFields({ ...resolved, signInId })
        : {
            ...(pinnedModel !== undefined ? { agentModel: pinnedModel } : {}),
            ...(pinnedProvider !== undefined ? { agentProvider: pinnedProvider } : {}),
          };
      const stats: Record<string, unknown> = { status: "backgrounded" };
      if (toolTitle === "Agent") {
        const subagentType =
          typeof inputRecord.subagent_type === "string" ? inputRecord.subagent_type : undefined;
        stats.subagent_type = subagentType;
        stats.description = description;
      } else if (toolTitle === "Bash") {
        stats.command = typeof inputRecord.command === "string" ? inputRecord.command : undefined;
        stats.description = description;
      } else {
        stats.description = description;
      }
      out[idx] = {
        id: settledId,
        kind: "tool",
        title: toolTitle,
        text: JSON.stringify(stats),
        ...identity,
        isBackgrounded: true,
      };
      return out;
    });
  };

  /** Moves the main conversation's running calls to the background and marks their rows. */
  const backgroundCurrentAgent = (cause?: BackgroundMoveCause): boolean => {
    const moved = bgControllers.backgroundMovableCalls(cause);
    for (const callId of moved)
      setAgentBackgrounded(callId, agentModelByCallIdRef.current.get(callId));
    return moved.length > 0;
  };

  return { agentBlockText, setAgentNested, setAgentBackgrounded, backgroundCurrentAgent };
}
