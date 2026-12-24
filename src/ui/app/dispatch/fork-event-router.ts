import { applyAgentIdentityToTranscript } from "@/engine/session/record/transcript-update.ts";
import type { RecordProviderUsageFn } from "@/engine/session/usage/record-provider-usage.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import type { AgentRunRoute, ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { addLiveOutputTokens } from "@/store/live-tokens/index.ts";
import { buildSkillCompletionSummary } from "@/ui/transcript/records/skill-completion.ts";
import type {
  NestedToolEntry,
  SkillProgressItem,
  TranscriptEntry,
  TranscriptWrite,
} from "@/ui/transcript/types";

export interface ForkEventRouterDeps {
  setTranscript: (value: TranscriptWrite) => void;
  forkToCallIdRef: { current: Map<string, string> };
  agentModelByCallIdRef: { current: Map<string, AgentRunRoute> };
  setAgentNested: (
    callId: string,
    mutator: (entries: NestedToolEntry[]) => NestedToolEntry[],
  ) => void;
  recordProviderUsage: RecordProviderUsageFn;
  broker: { read: () => { provider: ProviderId; model: string } };
}

/**
 * Routes a fork's live events into the transcript for a fork that no turn owns.
 * A fork spawned by a tool call rides the turn's own event queue and paints the
 * Agent row that call already put on screen; a fork started by a slash command
 * has no such row and no live turn to carry it, so its events land here and
 * drive the skill entry the renderer already knows how to draw. Events that do
 * name a parent tool call keep the agent shape, so one router serves both.
 */
export function createForkEventRouter(deps: ForkEventRouterDeps): {
  routeForkEvent: (event: ForkEvent) => void;
} {
  const {
    setTranscript,
    forkToCallIdRef,
    agentModelByCallIdRef,
    setAgentNested,
    recordProviderUsage,
    broker,
  } = deps;

  const updateSkillEntry = (
    forkId: string,
    mutator: (entry: TranscriptEntry) => TranscriptEntry,
  ): void => {
    const skillId = `t_${forkId}`;
    setTranscript((t) => {
      const idx = t.findIndex((entry) => entry.id === skillId);
      if (idx === -1) return t;
      const out = [...t];
      const existing = out[idx];
      if (existing) out[idx] = mutator(existing);
      return out;
    });
  };

  const pushSkillText = (forkId: string, text: string): void => {
    updateSkillEntry(forkId, (entry) => ({
      ...entry,
      progress: [...(entry.progress ?? []), { kind: "text", text }],
    }));
  };

  const appendSkillText = (forkId: string, text: string): void => {
    updateSkillEntry(forkId, (entry) => {
      const progress = entry.progress ?? [];
      const last = progress[progress.length - 1];
      if (last && last.kind === "text") {
        const next: SkillProgressItem[] = [...progress];
        next[next.length - 1] = { kind: "text", text: last.text + text };
        return { ...entry, progress: next };
      }
      return { ...entry, progress: [...progress, { kind: "text", text }] };
    });
  };

  const trimSkillText = (forkId: string, chars: number): void => {
    updateSkillEntry(forkId, (entry) => {
      const progress = [...(entry.progress ?? [])];
      // The voided attempt's text is always a contiguous tail of trailing text
      // items (tools only dispatch after a stream completes), so a tail-trim
      // removes exactly the discarded chars.
      let remaining = chars;
      while (remaining > 0 && progress.length > 0) {
        const last = progress[progress.length - 1];
        if (!last || last.kind !== "text") break;
        if (last.text.length > remaining) {
          progress[progress.length - 1] = {
            kind: "text",
            text: last.text.slice(0, last.text.length - remaining),
          };
          remaining = 0;
        } else {
          remaining -= last.text.length;
          progress.pop();
        }
      }
      return { ...entry, progress };
    });
  };

  const pushSkillTool = (forkId: string, toolName: string, args: unknown): void => {
    updateSkillEntry(forkId, (entry) => {
      const progress = entry.progress ?? [];
      return {
        ...entry,
        progress: [...progress, { kind: "tool", toolName, args, status: "running" }],
      };
    });
  };

  const finalizeSkillTool = (forkId: string, toolName: string, isError: boolean): void => {
    updateSkillEntry(forkId, (entry) => {
      const progress = entry.progress ?? [];
      const next = [...progress];
      for (let i = next.length - 1; i >= 0; i--) {
        const item = next[i];
        if (
          item &&
          item.kind === "tool" &&
          item.toolName === toolName &&
          item.status === "running"
        ) {
          next[i] = { ...item, status: isError ? "error" : "ok" };
          break;
        }
      }
      return { ...entry, progress: next };
    });
  };

  const resolveParentCallId = (event: ForkEvent): string | null => {
    if (event.parentToolCallId) return event.parentToolCallId;
    if (event.kind === "sidechain_persist_error") return null;
    const mapped = forkToCallIdRef.current.get(event.forkId);
    if (mapped) return mapped;
    return null;
  };

  const isAgentFork = (event: ForkEvent): boolean => resolveParentCallId(event) !== null;

  const routeForkEvent = (event: ForkEvent): void => {
    if (event.kind === "fork_start") {
      const parentCallId = event.parentToolCallId;
      if (parentCallId) {
        forkToCallIdRef.current.set(event.forkId, parentCallId);
        const run: AgentRunRoute = {
          provider: event.provider,
          model: event.model,
          ...(event.signInId !== undefined ? { signInId: event.signInId } : {}),
        };
        agentModelByCallIdRef.current.set(parentCallId, run);
        setTranscript((t) =>
          applyAgentIdentityToTranscript(t, parentCallId, { ...run, name: event.name }),
        );
        return;
      }
      setTranscript((t) => [
        ...t,
        {
          id: `t_${event.forkId}`,
          kind: "skill",
          text: "",
          skillName: event.name,
          progress: [],
          isActive: true,
          startedAt: Date.now(),
          inputTokens: 0,
          outputTokens: 0,
        },
      ]);
    } else if (event.kind === "fork_text_delta") {
      if (!isAgentFork(event)) {
        if (event.startsReply === true) pushSkillText(event.forkId, event.text);
        else appendSkillText(event.forkId, event.text);
        // Only skill forks drive the main live meter (their progress block reads
        // it). Agent forks render in their own transcript.
        addLiveOutputTokens(Math.round(event.text.length / 4));
      }
    } else if (event.kind === "fork_stream_reset") {
      if (event.discardedChars > 0 && !isAgentFork(event)) {
        trimSkillText(event.forkId, event.discardedChars);
        addLiveOutputTokens(-Math.round(event.discardedChars / 4));
      }
    } else if (event.kind === "fork_tool_dispatch_start") {
      const parentCallId = resolveParentCallId(event);
      if (parentCallId === null) {
        pushSkillTool(event.forkId, event.toolName, event.input);
      } else {
        setAgentNested(parentCallId, (prev) => [
          ...prev,
          { toolName: event.toolName, args: event.input, running: true },
        ]);
      }
    } else if (event.kind === "fork_tool_dispatch_complete") {
      const parentCallId = resolveParentCallId(event);
      if (parentCallId === null) {
        finalizeSkillTool(event.forkId, event.toolName, event.isError);
      } else {
        setAgentNested(parentCallId, (prev) => {
          const idx = prev.findIndex((e) => e.toolName === event.toolName && e.running);
          if (idx === -1) return prev;
          const out = [...prev];
          const existing = out[idx];
          if (existing) out[idx] = { ...existing, running: false };
          return out;
        });
      }
    } else if (event.kind === "fork_usage") {
      if (event.isSnapshot) return;
      const usageState = broker.read();
      recordProviderUsage(
        event.provider ?? usageState.provider,
        event.model ?? usageState.model,
        event.inputTokens,
        event.outputTokens,
        event.thoughtTokens ?? 0,
        event.cacheCreationInputTokens ?? 0,
        event.cacheReadInputTokens ?? 0,
        { isFork: true },
      );
      if (resolveParentCallId(event) === null) {
        updateSkillEntry(event.forkId, (entry) => ({
          ...entry,
          inputTokens: (entry.inputTokens ?? 0) + event.inputTokens,
          outputTokens: (entry.outputTokens ?? 0) + event.outputTokens,
        }));
      }
    } else if (event.kind === "fork_retry_status") {
      if (event.attempt >= 1) {
        const id = `retry_${event.forkId}`;
        setTranscript((t) => {
          const seconds = Math.max(1, Math.round(event.delayMs / 1000));
          const next: TranscriptEntry = {
            id,
            kind: "retry",
            text: event.reason,
            input: JSON.stringify({
              attempt: event.attempt,
              maxAttempts: event.maxAttempts,
              seconds,
              startedAt: Date.now(),
            }),
          };
          const filtered = t.filter((entry) => entry.kind !== "retry");
          return [...filtered, next];
        });
      }
    } else if (event.kind === "fork_complete") {
      forkToCallIdRef.current.delete(event.forkId);
      const skillId = `t_${event.forkId}`;
      setTranscript((t) => {
        const idx = t.findIndex((entry) => entry.id === skillId);
        if (idx === -1) return t;
        const out = [...t];
        const existing = out[idx];
        if (!existing || existing.kind !== "skill") return out;
        const summary = buildSkillCompletionSummary(
          existing.skillName,
          event.output,
          event.isError,
        );
        // Prose-output skills (e.g. /dream) carry their deliverable in the
        // fork's final text. The runner appendRecord's it as an
        // assistant_message, so resume renders it as a markdown bullet row;
        // mirror that live here so live === resume rather than dropping it.
        const answer =
          summary === null && !event.isError && event.output.trim().length > 0
            ? event.output
            : null;
        out[idx] = {
          ...existing,
          id: `r_${event.forkId}`,
          isActive: false,
          isError: event.isError,
          completedAt: Date.now(),
          // The answer reads once, in its own row: the replies that streamed it
          // leave the progress.
          ...(answer !== null ? { progress: withoutClosingReplies(existing.progress ?? []) } : {}),
        };
        if (summary !== null) {
          out.push({
            id: `s_${event.forkId}`,
            kind: "system",
            text: summary,
            isError: event.isError,
          });
        } else if (answer !== null) {
          out.push({
            id: `c_${event.forkId}`,
            kind: "assistant",
            text: answer,
          });
        }
        return out;
      });
    }
  };

  return { routeForkEvent };
}

/** The prose after a fork's last tool call is its closing reply — the answer it ends on. */
function withoutClosingReplies(progress: readonly SkillProgressItem[]): SkillProgressItem[] {
  const lastTool = progress.findLastIndex((item) => item.kind === "tool");
  return progress.slice(0, lastTool + 1);
}
