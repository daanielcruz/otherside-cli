import {
  agentTaskRoute,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import type { TurnObserver } from "@/engine/queue/turn/observer.ts";
import { appendRecord, nowIso, type Session } from "@/engine/session/index.ts";
import type { NestedToolCall } from "@/engine/session/record/schema.ts";
import {
  agentRouteFields,
  nestedCallsOf,
  resolveToolCompletion,
} from "@/engine/session/record/transcript-update.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { emitEnvBroadcast } from "@/kernel/channels/session-events.ts";
import { mcpCallIdentity } from "@/kernel/mcp/index.ts";
import type { MacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import type { AgentRunRoute, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

type SetState<T> = (value: T | ((prev: T) => T)) => void;
type Ref<T> = { current: T };

function agentResultStatus(
  isError: boolean,
  taskStatus: "running" | "completed" | "error" | "killed",
): "failed" | "stopped" | "completed" {
  if (isError) return "failed";
  if (taskStatus === "killed") return "stopped";
  return "completed";
}

export interface ToolDispatchHandlersDeps {
  session: Session;
  /** The route that produced the calls being recorded; a turn can change route between rounds. */
  producingRoute: () => ProviderModelRoute;
  endThinkingStatus: () => void;
  setSpinnerMode: (mode: "tool-use" | "requesting") => void;
  flushAssistant: (opts?: { allowEmpty?: boolean }) => Promise<TranscriptEntry[]>;
  setStreamingId: SetState<string | null>;
  setTranscript: (value: TranscriptWrite) => void;
  getTranscriptEntries: () => readonly TranscriptEntry[];
  transcriptBatch: MacrotaskBatch;
  setAgentBackgrounded: (callId: string, route?: AgentRunRoute) => void;
  agentModelByCallIdRef: Ref<Map<string, AgentRunRoute>>;
  activeToolsRef: Ref<number>;
  forkActionRef: Ref<Map<string, { count: number; lastLabel: string; backgrounded: boolean }>>;
  currentAgentCallIdRef: Ref<string | null>;
  turnHadVisibleOutputRef: Ref<boolean>;
  agentBlockText: (toolName: string, callId: string, input: unknown) => string;
  askAnswerEntry: (content: string, id: string, meta?: ToolResultMeta) => TranscriptEntry | null;
  silentToolNames: ReadonlySet<string>;
  /** True once the user stopped this turn: its rows were closed as interrupted then. */
  isStopped: () => boolean;
  /** A committed call started or was skipped; the stop no longer has to close its row itself. */
  onToolRowOpened: (callId: string) => void;
}

type ToolDispatchHandlers = Pick<
  TurnObserver,
  | "tool_dispatch_start"
  | "tool_dispatch_skipped"
  | "tool_dispatch_complete"
  | "tool_dispatch_progress"
  | "tool_dispatch_backgrounded"
>;

/**
 * The row of a call that starts. A row opened while the call waited for its turn
 * starts its clock now; any other row of the call already stands as it is.
 */
function startToolRow(
  entries: readonly TranscriptEntry[],
  started: TranscriptEntry & { startedAt: number },
): readonly TranscriptEntry[] {
  const callId = started.id.slice("t_".length);
  const index = entries.findIndex((entry) => entry.id === started.id || entry.id === `r_${callId}`);
  if (index === -1) return [...entries, started];
  const existing = entries[index];
  if (existing === undefined || existing.id !== started.id || existing.startedAt !== undefined) {
    return entries;
  }
  const next = [...entries];
  next[index] = { ...existing, startedAt: started.startedAt };
  return next;
}

export function createToolDispatchHandlers(deps: ToolDispatchHandlersDeps): ToolDispatchHandlers {
  const {
    session,
    producingRoute,
    endThinkingStatus,
    setSpinnerMode,
    flushAssistant,
    setStreamingId,
    setTranscript,
    getTranscriptEntries,
    transcriptBatch,
    setAgentBackgrounded,
    agentModelByCallIdRef,
    activeToolsRef,
    forkActionRef,
    currentAgentCallIdRef,
    turnHadVisibleOutputRef,
    agentBlockText,
    askAnswerEntry,
    silentToolNames,
    isStopped,
    onToolRowOpened,
  } = deps;

  const agentForCall = ({ id, name }: { id: string; name: string }) => {
    if (name !== "Agent") return {};
    const task = listBackgroundTasks().find((task) => task.parentToolCallId === id);
    const route =
      task?.sessionId === session.id && task.runGeneration === 0 ? agentTaskRoute(task) : undefined;
    return { task, agentRoute: route ?? agentModelByCallIdRef.current.get(id) };
  };

  // The calls the agent's row lists once every pending row update has landed.
  const agentNestedCalls = (runningId: string): NestedToolCall[] => {
    transcriptBatch.flushNow();
    return nestedCallsOf(getTranscriptEntries(), runningId);
  };

  const settleSpinnerWithTranscript = (shouldRequestModel: boolean): void => {
    if (!shouldRequestModel) return;
    transcriptBatch.enqueue(() => setSpinnerMode("requesting"));
    transcriptBatch.flushNow();
  };

  // Captured at the call's start because only a live server knows it: the label
  // is rebuilt from here once the server is gone. A call that never started is
  // recorded when it is skipped.
  const appendToolCallRecord = async (ev: {
    id: string;
    name: string;
    input: unknown;
  }): Promise<void> => {
    const mcpIdentity = mcpCallIdentity(ev.name);
    await appendRecord(session, {
      type: "tool_call",
      ts: nowIso(),
      tool_name: ev.name,
      args: ev.input,
      call_id: ev.id,
      ...(mcpIdentity ? { mcpIdentity } : {}),
      ...producingRoute(),
    });
  };

  return {
    tool_dispatch_start: async (ev) => {
      // A call that starts after the stop records its call so the interrupted
      // result has its pair, and nothing else: its row already reads Interrupted.
      if (isStopped()) {
        await appendToolCallRecord(ev);
        return;
      }
      endThinkingStatus();
      emitEnvBroadcast(
        JSON.stringify({
          op: "tool_start",
          session_id: session.id,
          ts: nowIso(),
          call_id: ev.id,
          tool: ev.name,
        }),
      );
      activeToolsRef.current += 1;
      setSpinnerMode("tool-use");
      const anchored = getTranscriptEntries().some(
        (entry) => entry.id === `t_${ev.id}` || entry.id === `r_${ev.id}`,
      );
      const flushed = anchored ? [] : await flushAssistant();
      if (flushed.length > 0) setStreamingId(null);
      await appendToolCallRecord(ev);
      // Stopped while the call was being recorded: the stop closed its row.
      if (isStopped()) return;
      if (ev.name === "Agent") {
        currentAgentCallIdRef.current = ev.id;
        agentModelByCallIdRef.current.delete(ev.id);
        forkActionRef.current.set(ev.id, {
          count: 0,
          lastLabel: "Initializing…",
          backgrounded: false,
        });
      }
      onToolRowOpened(ev.id);
      if (!silentToolNames.has(ev.name)) {
        turnHadVisibleOutputRef.current = true;
        setTranscript((t) =>
          startToolRow(t, {
            id: `t_${ev.id}`,
            kind: "tool",
            title: ev.name,
            text: agentBlockText(ev.name, ev.id, ev.input),
            startedAt: Date.now(),
          }),
        );
      }
    },
    tool_dispatch_skipped: async (ev) => {
      // The pair is recorded however the row stands, so a resumed conversation
      // reads the call and the decline it returned.
      await appendToolCallRecord(ev);
      await appendRecord(session, {
        type: "tool_result",
        ts: nowIso(),
        call_id: ev.id,
        result: ev.content,
        is_error: true,
      });
      onToolRowOpened(ev.id);
      if (isStopped() || silentToolNames.has(ev.name)) return;
      turnHadVisibleOutputRef.current = true;
      setTranscript((t) =>
        resolveToolCompletion(t, {
          runningId: `t_${ev.id}`,
          backgroundedId: `b_${ev.id}`,
          resolved: {
            id: `r_${ev.id}`,
            kind: "tool",
            title: ev.name,
            input: agentBlockText(ev.name, ev.id, ev.input),
            text: ev.content,
            isError: true,
          },
        }),
      );
    },
    tool_dispatch_complete: async (ev) => {
      const stopped = isStopped();
      if (!stopped) activeToolsRef.current = Math.max(0, activeToolsRef.current - 1);
      emitEnvBroadcast(
        JSON.stringify({
          op: "tool_complete",
          session_id: session.id,
          ts: nowIso(),
          call_id: ev.id,
          tool: ev.name,
        }),
      );
      const shouldRequestModel = !stopped && activeToolsRef.current === 0;
      const startId = `t_${ev.id}`;
      const completeId = `r_${ev.id}`;
      const { task, agentRoute } = agentForCall(ev);
      const agentFields = agentRoute ? agentRouteFields(agentRoute) : {};
      if (ev.name === "Agent") {
        agentModelByCallIdRef.current.delete(ev.id);
        forkActionRef.current.delete(ev.id);
        if (currentAgentCallIdRef.current === ev.id) {
          currentAgentCallIdRef.current = null;
        }
      }
      let displayText = ev.displayContent ?? ev.content;
      const nestedCalls = ev.name === "Agent" ? agentNestedCalls(startId) : [];
      if (task) {
        displayText = JSON.stringify({
          status: agentResultStatus(ev.isError, task.status),
          subagent_type: task.agentName,
          description: task.description ?? "",
          totalToolUseCount: task.actions.length,
          totalTokens: task.inputTokens + task.outputTokens,
          totalDurationMs: task.endedAt ? task.endedAt - task.startedAt : 0,
          ...(ev.isError ? { reason: ev.content } : {}),
        });
      }
      const persistedResult =
        ev.resultContent ??
        (ev.toolReferences
          ? ev.toolReferences.map((name) => ({ type: "tool_reference", tool_name: name }))
          : ev.content);
      await appendRecord(session, {
        type: "tool_result",
        ts: nowIso(),
        call_id: ev.id,
        result: persistedResult,
        ...(task ? { toolUseResult: displayText } : {}),
        is_error: ev.isError,
        ...(ev.meta ? { meta: ev.meta } : {}),
        ...agentFields,
        ...(nestedCalls.length > 0 ? { nestedCalls } : {}),
      });
      if (ev.name === "AskUserQuestion") {
        const askEntry = askAnswerEntry(ev.content, `aq_${ev.id}`, ev.meta);
        if (askEntry) setTranscript((t) => [...t, askEntry]);
      }
      if (!silentToolNames.has(ev.name)) {
        const backgroundedId = `b_${ev.id}`;
        const resolved: TranscriptEntry = {
          id: completeId,
          kind: "tool",
          title: ev.name,
          text: displayText,
          isError: ev.isError,
          ...agentFields,
          ...(ev.meta ? { resultMeta: ev.meta } : {}),
        };
        setTranscript((t) =>
          t.some((entry) => entry.id === completeId)
            ? t.map((entry) => (entry.id === completeId ? { ...entry, ...resolved } : entry))
            : resolveToolCompletion(t, { runningId: startId, backgroundedId, resolved }),
        );
      }
      settleSpinnerWithTranscript(shouldRequestModel);
    },
    tool_dispatch_progress: (ev) => {
      if (ev.progress.kind === "text") {
        const liveId = `t_${ev.id}`;
        const liveText = ev.progress.text;
        const liveMeter = ev.progress.meter;
        setTranscript((t) => {
          const idx = t.findIndex((entry) => entry.id === liveId);
          if (idx === -1) return t;
          const existing = t[idx];
          if (!existing || existing.liveOutput === liveText) return t;
          const out = [...t];
          const { liveMeter: _previousMeter, ...rest } = existing;
          out[idx] = { ...rest, liveOutput: liveText, ...(liveMeter ? { liveMeter } : {}) };
          return out;
        });
      }
    },
    tool_dispatch_backgrounded: (ev) => {
      const { agentRoute } = agentForCall(ev);
      const stopped = isStopped();
      if (!stopped) activeToolsRef.current = Math.max(0, activeToolsRef.current - 1);
      const shouldRequestModel = !stopped && activeToolsRef.current === 0;
      setAgentBackgrounded(ev.id, agentRoute);
      settleSpinnerWithTranscript(shouldRequestModel);
      if (ev.name === "Agent") agentModelByCallIdRef.current.delete(ev.id);
      forkActionRef.current.delete(ev.id);
      if (currentAgentCallIdRef.current === ev.id) {
        currentAgentCallIdRef.current = null;
      }
    },
  };
}
