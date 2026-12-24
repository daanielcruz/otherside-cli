import { foldLoopTick } from "@/engine/background/loop/tick.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { applyCodexQuotaWarning, type CodexUsage } from "@/engine/providers/codex/usage.ts";
import type { UndispatchedToolCall } from "@/engine/queue/runtime/cancellation.ts";
import { createGoalEventHandlers } from "@/engine/queue/turn/goal-events.ts";
import type { TurnObserver } from "@/engine/queue/turn/observer.ts";
import { emptyProgressState } from "@/engine/queue/turn/progress.ts";
import { turnIsSpoken } from "@/engine/queue/turn/spoken-turn.ts";
import { createStreamCommitter } from "@/engine/queue/turn/stream-committer.ts";
import { createToolDispatchHandlers } from "@/engine/queue/turn/tool-dispatch-handlers.ts";
import type { TurnFailure } from "@/engine/queue/turn/turn-error.ts";
import { createTurnUsageTracker } from "@/engine/queue/turn/usage-tracker.ts";
import { pickVerbForTurn } from "@/engine/queue/turn/verb.ts";
import { clearLastUsage } from "@/engine/session/compact/last-usage.ts";
import { MICRO_COMPACT_CLEARED_MESSAGE } from "@/engine/session/compact/micro.ts";
import { nowIso, type Session } from "@/engine/session/index.ts";
import type { UserMessageRecord } from "@/engine/session/record/index.ts";
import {
  applyAgentIdentityToTranscript,
  rewriteClearedToolResults,
} from "@/engine/session/record/transcript-update.ts";
import type {
  NestedToolEntry,
  TranscriptEntry,
  TranscriptWrite,
} from "@/engine/session/record/types.ts";
import { estimatedMainContext } from "@/engine/session/usage/main-context.ts";
import { emptyTokenTotals, type TokenTotals } from "@/engine/session/usage/provider.ts";
import { readResetStatusAtStop, resetProviderAtStop } from "@/engine/session/usage/resets.ts";
import type { ContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import { spokenRowText } from "@/engine/voice/voice-chat.ts";
import { emitQueuedInputDrained } from "@/kernel/channels/session-events.ts";
import { mcpCallIdentity } from "@/kernel/mcp/index.ts";
import type { MacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { AssistantPhase, Message, ToolResultMeta } from "@/kernel/std/types/message.ts";
import type {
  AgentRunRoute,
  ProviderId,
  ProviderModelRoute,
} from "@/kernel/std/types/provider-ids.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import type { SpinnerMode } from "@/kernel/std/types/spinner-mode.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

type SetState<T> = (value: T | ((prev: T) => T)) => void;
type Ref<T> = { current: T };
type BrokerState = ReturnType<BrokerHandle["read"]>;
type RetryStatus = {
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  startedAt: number;
  reason: string;
  status?: number;
  message?: string;
} | null;
type TuiViewAction =
  | { type: "view/setSpinnerMode"; mode: SpinnerMode }
  | { type: "view/setRetryStatus"; status: RetryStatus }
  | { type: "view/setTurnVerb"; verb: string };

export interface TuiTurnObserverDeps {
  startId: string;
  session: Session;
  broker: BrokerHandle;
  turnState: BrokerState;
  recordProviderUsage: (
    provider: ProviderId,
    model: string,
    inputTokens?: number,
    outputTokens?: number,
    thoughtTokens?: number,
    cacheCreationInputTokens?: number,
    cacheReadInputTokens?: number,
    options?: {
      countRequest?: boolean;
      estimated?: boolean;
      isFork?: boolean;
      contextUsage?: ContextUsageSnapshot;
    },
  ) => void;
  mergeContextUsageSnapshot: (
    previous: ContextUsageSnapshot,
    event: Partial<ContextUsageSnapshot>,
  ) => ContextUsageSnapshot;
  setStreamingText: SetState<string>;
  setStreamingThinking: SetState<string>;
  setStreamingCommittedLen: SetState<number>;
  setStreamingId: SetState<string | null>;
  setTranscript: (value: TranscriptWrite) => void;
  getTranscriptEntries: () => readonly TranscriptEntry[];
  transcriptBatch: MacrotaskBatch;
  setProgressInputTokens: SetState<number>;
  setProgressStartedAt: SetState<number | null>;
  setCodexUsage: SetState<CodexUsage | null>;
  setMainTokenTotals: SetState<TokenTotals>;
  setMainLastContext: SetState<ContextUsageSnapshot>;
  setContextWarningSuppressed: SetState<boolean>;
  setAgentNested: (
    callId: string,
    mutator: (entries: NestedToolEntry[]) => NestedToolEntry[],
  ) => void;
  setAgentBackgrounded: (callId: string, route?: AgentRunRoute) => void;
  agentModelByCallIdRef: Ref<Map<string, AgentRunRoute>>;
  activeToolsRef: Ref<number>;
  forkActionRef: Ref<Map<string, { count: number; lastLabel: string; backgrounded: boolean }>>;
  currentAgentCallIdRef: Ref<string | null>;
  forkToCallIdRef: Ref<Map<string, string>>;
  turnHadVisibleOutputRef: Ref<boolean>;
  turnSeedRef: Ref<number>;
  endThinkingStatus: () => void;
  beginThinkingStatus: () => void;
  /** `provider` names the conversation's own stop; a delegated agent's stop leaves it out. */
  handleQuotaExhausted: (resetEpochMs: number | null, provider?: string) => void;
  reportTurnError: (failure: TurnFailure) => Promise<void>;
  agentBlockText: (toolName: string, callId: string, input: unknown) => string;
  askAnswerEntry: (content: string, id: string, meta?: ToolResultMeta) => TranscriptEntry | null;
  silentToolNames: ReadonlySet<string>;
  dispatch: (action: TuiViewAction) => void;
  setLiveOutputTokens: (value: number) => void;
  emitPushEvent: (eventType: string, plaintext: string) => void;
}

export interface TurnFreeze {
  textRuns: Array<{ text: string; phase?: AssistantPhase }>;
  undispatchedTools: UndispatchedToolCall[];
}

export interface TuiTurnHandle {
  observer: TurnObserver;
  flushAssistant: (opts?: { allowEmpty?: boolean }) => Promise<TranscriptEntry[]>;
  /** Settles the reply streamed so far and opens a new entry for what streams next. */
  settleLiveReply: () => Promise<void>;
  flushUsage: () => void;
  flushTurnEnd: () => void;
  /** Stops the turn's view: nothing it streams later opens a live row. */
  freeze: () => TurnFreeze;
  /** Removes the rows of calls that never started once the turn has ended. */
  dropUnstartedRows: () => void;
  snapshot: () => {
    acc: string;
    accThinking: string;
    sawUsageEvent: boolean;
    progressState: ReturnType<typeof emptyProgressState>;
  };
}

export function makeTuiTurnObserver(deps: TuiTurnObserverDeps): TuiTurnHandle {
  const {
    startId,
    session,
    broker,
    turnState,
    recordProviderUsage,
    mergeContextUsageSnapshot,
    setStreamingText,
    setStreamingThinking,
    setStreamingCommittedLen,
    setStreamingId,
    setTranscript,
    getTranscriptEntries,
    transcriptBatch,
    setProgressInputTokens,
    setProgressStartedAt,
    setCodexUsage,
    setMainTokenTotals,
    setMainLastContext,
    setContextWarningSuppressed,
    setAgentNested,
    setAgentBackgrounded,
    agentModelByCallIdRef,
    activeToolsRef,
    forkActionRef,
    currentAgentCallIdRef,
    forkToCallIdRef,
    turnHadVisibleOutputRef,
    turnSeedRef,
    endThinkingStatus,
    beginThinkingStatus,
    handleQuotaExhausted,
    reportTurnError,
    agentBlockText,
    askAnswerEntry,
    silentToolNames,
    dispatch,
    setLiveOutputTokens,
    emitPushEvent,
  } = deps;

  // The route that opened the CURRENT stream attempt (stamped on its
  // message_start). Defaults to the turn-start snapshot until the first
  // attempt reports in. Records label what an attempt produced with it, so a
  // model switch between rounds of one turn relabels only the rounds after it.
  let attemptRoute: ProviderModelRoute = { provider: turnState.provider, model: turnState.model };
  const producingRoute = (): ProviderModelRoute => attemptRoute;
  let settleBeforeNextRound = false;
  let turnHasSpoken = Array.isArray(session.records) && turnIsSpoken(session.records);

  const usageTracker = createTurnUsageTracker({
    session,
    producingRoute,
    recordProviderUsage,
    mergeContextUsageSnapshot,
    setProgressInputTokens,
    setLiveOutputTokens,
  });
  const committer = createStreamCommitter({
    startId,
    session,
    producingRoute,
    setStreamingText,
    setStreamingThinking,
    setStreamingCommittedLen,
    setTranscript,
    takeRequestUsageStamp: usageTracker.takeRequestUsageStamp,
    appendUsageOnlyAssistantRecord: usageTracker.appendUsageOnlyAssistantRecord,
    // A promoted headline rides the turn's existing verb channel — it lives
    // for the rest of this turn step and is overwritten by the next headline
    // or by the next turn's pickVerbForTurn roll (submitted-turn.ts).
    onThinkingHeadline: (headline) => dispatch({ type: "view/setTurnVerb", verb: headline }),
    // Classify reasoning by the route that PRODUCED the attempt (stamped on
    // message_start), never by the live broker: a mid-stream route switch must
    // not flip headline stripping while the old provider's bytes still arrive.
    reasoningHeadlinesEnabled: () =>
      getProviderConfig(attemptRoute.provider)?.featureFlags?.reasoningHeadlines === true,
  });
  // Settle the live reply and give whatever streams next its own transcript entry.
  const settleIntoNextEntry = async (nextId: string): Promise<void> => {
    const flushed = await committer.flushAssistant();
    if (flushed.length === 0) return;
    committer.setCurId(nextId);
    setStreamingId(nextId);
  };
  const settleLiveReply = (): Promise<void> =>
    settleIntoNextEntry(`a_${session.eventSeq}_${Date.now()}`);
  // Calls the reply committed whose rows have not opened yet: a stop in that gap
  // closes them itself, since their start arrives only after the stop.
  const undispatchedTools = new Map<string, UndispatchedToolCall>();
  let stopped = false;
  const toolHandlers = createToolDispatchHandlers({
    session,
    producingRoute,
    endThinkingStatus,
    setSpinnerMode: (mode) => dispatch({ type: "view/setSpinnerMode", mode }),
    flushAssistant: committer.flushAssistant,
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
    isStopped: () => stopped,
    onToolRowOpened: (callId) => {
      undispatchedTools.delete(callId);
    },
  });

  // Every call of a round shows from the moment the round ends, in the order the
  // model wrote them, each waiting until its own start stamps its clock.
  const openWaitingRows = (): void => {
    const recorded = recordedToolUseIds(session.messages);
    const waiting = [...undispatchedTools.values()].filter(
      (call) => recorded.has(call.id) && !silentToolNames.has(call.title),
    );
    if (waiting.length === 0) return;
    turnHadVisibleOutputRef.current = true;
    setTranscript((entries) => [
      ...entries,
      ...waiting
        .filter((call) => !entries.some((entry) => toolCallIdOf(entry) === call.id))
        .map(waitingRow),
    ]);
  };
  // A call whose row opened but never started, because the turn ended some other
  // way than a decline, leaves no row: the conversation holds no record of it.
  const dropUnstartedRows = (): void => {
    if (stopped || undispatchedTools.size === 0) return;
    const unstarted = new Set(undispatchedTools.keys());
    setTranscript((entries) =>
      entries.filter(
        (entry) => !(entry.id.startsWith("t_") && unstarted.has(entry.id.slice("t_".length))),
      ),
    );
  };

  const goalHandlers = createGoalEventHandlers({
    session,
    setTranscript,
    turnHadVisibleOutputRef,
    settleLiveReply,
  });
  const provisionalToolIds = new Set<string>();
  const observer: TurnObserver = {
    onAny: (ev) => {
      usageTracker.applyToProgress(ev);
      if (ev.kind !== "retry_status" && ev.kind !== "fork_retry_status") {
        dispatch({ type: "view/setRetryStatus", status: null });
      }
    },
    text_delta: (ev) => {
      endThinkingStatus();
      dispatch({ type: "view/setSpinnerMode", mode: "responding" });
      turnHadVisibleOutputRef.current = true;
      committer.addText(ev.text, {
        ...(ev.phase !== undefined ? { phase: ev.phase } : {}),
        ...(ev.itemId !== undefined ? { itemId: ev.itemId } : {}),
      });
    },
    text_phase: (ev) => {
      committer.setTextPhase(ev.itemId, ev.phase);
    },
    thinking_delta: (ev) => {
      dispatch({ type: "view/setSpinnerMode", mode: "thinking" });
      beginThinkingStatus();
      turnHadVisibleOutputRef.current = true;
      committer.addThinking(ev.text);
    },
    thinking_signature: (ev) => {
      committer.setSignature(ev.signature);
    },
    message_start: async (ev) => {
      // A round that ended without tool calls continues only on new model input (a
      // completion notification, a queued message, a goal or stop-hook prompt); that
      // reply is its own entry.
      if (settleBeforeNextRound) {
        settleBeforeNextRound = false;
        await settleLiveReply();
      }
      const previousAttemptProvider = attemptRoute.provider;
      attemptRoute = {
        provider: ev.provider ?? attemptRoute.provider,
        model: ev.model ?? attemptRoute.model,
      };
      // A route switch away from a headline-promoting provider strands its
      // last headline on the verb channel; roll the turn's own verb back.
      if (
        attemptRoute.provider !== previousAttemptProvider &&
        getProviderConfig(attemptRoute.provider)?.featureFlags?.reasoningHeadlines !== true
      ) {
        dispatch({ type: "view/setTurnVerb", verb: pickVerbForTurn(turnSeedRef.current) });
      }
      usageTracker.resetForMessageStart();
    },
    usage: (ev) => {
      usageTracker.applyUsageEvent(ev);
    },
    usage_limits: (ev) => {
      if (ev.provider === "codex") {
        const codexEvUsage = ev.usage as CodexUsage;
        setCodexUsage(codexEvUsage);
        applyCodexQuotaWarning(codexEvUsage, ev.account);
      }
    },
    message_stop: () => {
      endThinkingStatus();
      usageTracker.flushUsage();
      // The protocol stop does not settle the assistant record. Keep the flushed
      // live tail mounted until flushAssistant publishes its settled replacement;
      // the turn owner clears live state after that handoff.
      committer.flushLive();
    },
    tool_call_start: async (ev) => {
      if (!ev.serverHandled || silentToolNames.has(ev.name) || provisionalToolIds.has(ev.id))
        return;
      provisionalToolIds.add(ev.id);
      endThinkingStatus();
      await committer.flushAssistant();
      turnHadVisibleOutputRef.current = true;
      setTranscript((entries) => [
        ...entries,
        {
          id: `t_${ev.id}`,
          kind: "tool",
          title: ev.name,
          text: JSON.stringify(ev.input ?? {}),
          startedAt: Date.now(),
        },
      ]);
    },
    tool_call_input_delta: (ev) => {
      const provisional = ev.provisional;
      if (!provisional) return;
      setTranscript((entries) =>
        entries.map((entry) => {
          if (entry.id !== `t_${ev.id}`) return entry;
          const input = JSON.stringify(provisional.input);
          if (!provisional.result) return { ...entry, text: input };
          return {
            id: `r_${ev.id}`,
            kind: "tool",
            title: entry.title ?? "tool",
            input,
            text: provisional.result.content,
            isError: provisional.result.isError,
          };
        }),
      );
    },
    tool_call_complete: (ev) => {
      provisionalToolIds.delete(ev.id);
      if (ev.serverHandled || silentToolNames.has(ev.name)) return;
      undispatchedTools.set(ev.id, {
        id: ev.id,
        title: ev.name,
        input: agentBlockText(ev.name, ev.id, ev.input),
      });
    },
    ...toolHandlers,
    micro_compact: (ev) => {
      if (ev.clearedToolUseIds && ev.clearedToolUseIds.length > 0) {
        const clearedSet: ReadonlySet<string> = new Set(ev.clearedToolUseIds);
        setTranscript((t) =>
          rewriteClearedToolResults(t, clearedSet, MICRO_COMPACT_CLEARED_MESSAGE),
        );
      }
    },
    compact_start: async () => {
      endThinkingStatus();
      await settleLiveReply();
      setProgressStartedAt(Date.now());
      dispatch({ type: "view/setTurnVerb", verb: "Compacting conversation" });
    },
    compact_done: (ev) => {
      dispatch({ type: "view/setRetryStatus", status: null });
      // A failed compaction leaves the conversation exactly as it was, so every
      // reading of it has to survive too. Zeroing the totals here reported an
      // empty context for a full one — and a summary request dying on a dropped
      // connection is the common way to reach this branch.
      if (ev.mode !== "failed") {
        setMainTokenTotals(emptyTokenTotals());
        clearLastUsage();
        setMainLastContext(estimatedMainContext(session.messages, broker.read()));
        setContextWarningSuppressed(true);
      }
      setProgressInputTokens(0);
      setLiveOutputTokens(0);
      dispatch({ type: "view/setTurnVerb", verb: pickVerbForTurn(turnSeedRef.current) });
      const seconds = Math.max(0, Math.round(ev.durationMs / 1000));
      const text =
        ev.mode === "failed"
          ? `Conversation compact failed (${seconds}s) — ${ev.error ?? "summary fork failed"}`
          : ev.truncatedMessages > 0
            ? `Conversation compacted (${seconds}s · truncated ${ev.truncatedMessages} oldest message${ev.truncatedMessages === 1 ? "" : "s"})`
            : `Conversation compacted (${seconds}s)`;
      setTranscript((t) => [
        ...t,
        {
          id: `compact_done_${session.eventSeq}_${t.length}`,
          kind: "compaction",
          text,
          muted: true,
          ...(ev.mode === "failed" ? { isError: true } : {}),
          ...(ev.restoredFiles && ev.restoredFiles.length > 0
            ? { filesRead: ev.restoredFiles }
            : {}),
        },
      ]);
    },
    ...goalHandlers,
    loop_tick: (ev) => {
      const line: TranscriptEntry = {
        id: `loop_tick_${ev.firedAt}`,
        kind: "system",
        text: ev.text,
        loopTick: true,
      };
      setTranscript((t) => foldLoopTick(t, line, ev.folds));
    },
    scheduled_task_fire: (ev) => {
      setTranscript((t) => [
        ...t,
        { id: `scheduled_task_fire_${ev.firedAt}`, kind: "system", text: ev.text },
      ]);
    },
    queued_input_drained: async (ev) => {
      await settleLiveReply();
      if (ev.messages.some((msg) => msg.fromVoice)) turnHasSpoken = true;
      const baseId = `qmid_${Date.now()}`;
      // The drainer made each delivery durable before the model read it, so a row
      // anchors to its record and a rewind to it cuts exactly that message out.
      for (const msg of ev.messages) session.append("user_input", { text: msg.text });
      setTranscript((t) => [
        ...t,
        ...ev.messages.map((msg, i) => drainedUserRow(`${baseId}_${i}`, msg, msg.recordUuid)),
      ]);
      emitQueuedInputDrained(ev.messages);
    },
    fork_start: (ev) => {
      const callId = ev.parentToolCallId ?? forkToCallIdRef.current.get(ev.forkId);
      if (callId) {
        const { provider, model, signInId } = ev;
        agentModelByCallIdRef.current.set(callId, { provider, model, signInId });
        setTranscript((entries) => applyAgentIdentityToTranscript(entries, callId, ev));
      }
    },
    fork_tool_dispatch_start: (ev) => {
      const callId =
        ev.parentToolCallId ??
        forkToCallIdRef.current.get(ev.forkId) ??
        currentAgentCallIdRef.current;
      if (callId) {
        // A nested row is never persisted, so its identity has to be read while
        // the server is still registered — the row outlives the fork that made it.
        const nestedIdentity = mcpCallIdentity(ev.toolName);
        setAgentNested(callId, (prev) => [
          ...prev,
          {
            toolName: ev.toolName,
            args: ev.input,
            running: true,
            ...(nestedIdentity ? { mcpIdentity: nestedIdentity } : {}),
          },
        ]);
      }
    },
    fork_tool_dispatch_complete: (ev) => {
      const callId =
        ev.parentToolCallId ??
        forkToCallIdRef.current.get(ev.forkId) ??
        currentAgentCallIdRef.current;
      if (callId) {
        setAgentNested(callId, (prev) => {
          const idx = prev.findIndex((e) => e.toolName === ev.toolName && e.running);
          if (idx === -1) return prev;
          const out = [...prev];
          const existing = out[idx];
          if (existing) out[idx] = { ...existing, running: false };
          return out;
        });
      }
    },
    fork_usage: (ev) => {
      if (ev.isSnapshot) return;
      recordProviderUsage(
        ev.provider ?? turnState.provider,
        ev.model ?? turnState.model,
        ev.inputTokens,
        ev.outputTokens,
        ev.thoughtTokens ?? 0,
        ev.cacheCreationInputTokens ?? 0,
        ev.cacheReadInputTokens ?? 0,
        { isFork: true },
      );
    },
    // An output-limit continuation resumes mid-thought, so it stays in the same entry.
    silent_turn_end_recovery: () => {
      settleBeforeNextRound = false;
    },
    turn_end: async (ev) => {
      if (ev.stopReason !== "tool_calls") {
        settleBeforeNextRound = true;
        return;
      }
      endThinkingStatus();
      // Settle under the current ID before handing the live slot to the response
      // that follows tool execution. A later tool_dispatch_start flush is empty.
      await committer.flushAssistant();
      openWaitingRows();
      const nextId = `a_${session.eventSeq}_${ev.turn + 1}`;
      committer.setCurId(nextId);
      setStreamingId(nextId);
    },
    retry_status: (ev) => {
      dispatch({
        type: "view/setRetryStatus",
        status: {
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          startedAt: Date.now(),
          reason: ev.reason,
          ...(typeof ev.status === "number" ? { status: ev.status } : {}),
          ...(typeof ev.message === "string" ? { message: ev.message } : {}),
        },
      });
    },
    stream_reset: () => {
      // The failed attempt's partial output is void — drop it from the live
      // stream and the transcript before the transparent re-send repaints it.
      endThinkingStatus();
      setTranscript((entries) =>
        entries.filter((entry) => !provisionalToolIds.has(entry.id.replace(/^[tr]_/, ""))),
      );
      provisionalToolIds.clear();
      committer.reset();
    },
    error: async (ev) => {
      endThinkingStatus();
      if (ev.meta?.errorClass !== "subagent-background") turnHadVisibleOutputRef.current = true;
      await reportTurnError({ message: ev.error, ...(ev.meta ? { meta: ev.meta } : {}) });
    },
    quota_exhausted: async (ev) => {
      endThinkingStatus();
      // A throttle or a depleted balance cannot be recovered by the usage-window chooser.
      if (ev.reason === "rate_limited" || ev.meta?.providerContext?.failure === "billing") {
        turnHadVisibleOutputRef.current = true;
        await reportTurnError({ message: ev.message, ...(ev.meta ? { meta: ev.meta } : {}) });
        return;
      }
      const signedAs = { sessionId: deps.session.id, cwd: deps.session.storageCwd };
      readResetStatusAtStop(ev, signedAs);
      handleQuotaExhausted(ev.resetEpochMs, resetProviderAtStop(ev, signedAs));
      // The chooser is the typed turn's whole answer; a spoken request reads the failure from the record.
      if (turnHasSpoken || (Array.isArray(session.records) && turnIsSpoken(session.records))) {
        await reportTurnError({ message: ev.message, ...(ev.meta ? { meta: ev.meta } : {}) });
      }
    },
    fork_quota_exhausted: (ev) => {
      // A fork's soft rate limit already surfaced as that fork's contained
      // error tool_result; cancelling the whole turn (and every sibling fork)
      // for it would trade one dead agent for a dead turn.
      if (ev.reason === "rate_limited") return;
      handleQuotaExhausted(ev.resetEpochMs);
    },
    fork_retry_status: (ev) => {
      dispatch({
        type: "view/setRetryStatus",
        status: {
          attempt: ev.attempt,
          maxAttempts: ev.maxAttempts,
          delayMs: ev.delayMs,
          startedAt: Date.now(),
          reason: ev.reason,
        },
      });
    },
  };

  return {
    observer,
    flushAssistant: committer.flushAssistant,
    settleLiveReply,
    flushUsage: usageTracker.flushUsage,
    flushTurnEnd: usageTracker.flushTurnEnd,
    freeze: () => {
      stopped = true;
      // Only a call the conversation already holds is the stop's to close: one
      // still streaming never reaches the model, so the reply text and the
      // interruption marker stand for it instead.
      const recorded = recordedToolUseIds(session.messages);
      return {
        textRuns: committer.freeze(),
        undispatchedTools: [...undispatchedTools.values()].filter((call) => recorded.has(call.id)),
      };
    },
    dropUnstartedRows,
    snapshot: () => ({ ...committer.snapshot(), ...usageTracker.snapshot() }),
  };
}

/** A call's row before it starts: no clock yet, so it reads as waiting. */
function waitingRow(call: UndispatchedToolCall): TranscriptEntry {
  return { id: `t_${call.id}`, kind: "tool", title: call.title, text: call.input };
}

function toolCallIdOf(entry: TranscriptEntry): string | null {
  if (entry.kind !== "tool") return null;
  const match = /^[trb]_(.+)$/.exec(entry.id);
  return match?.[1] ?? null;
}

function recordedToolUseIds(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const block of message.content) if (block.type === "tool_use") ids.add(block.id);
  }
  return ids;
}

export function drainedUserRecord(
  msg: DrainedQueuedMessage,
  turnState: BrokerState,
): UserMessageRecord {
  const inlineImages = msg.blocks.filter((b) => b.type === "image");
  const remotePayload = isRecord(msg.remotePayload) ? msg.remotePayload : null;
  const remoteAttachments = Array.isArray(remotePayload?.attachments)
    ? remotePayload.attachments
    : [];
  const remoteId = remotePayload?.queueId ?? remotePayload?.queue_id ?? remotePayload?.id;
  const queueId = msg.queueId ?? (typeof remoteId === "string" ? remoteId : undefined);
  return {
    type: "user_message",
    ts: nowIso(),
    content: msg.text,
    modelContent: msg.blocks,
    provider: turnState.provider,
    model: turnState.model,
    ...(msg.pastedImages && msg.pastedImages.length > 0
      ? {
          pastedImages: msg.pastedImages,
          imagePasteIds: msg.pastedImages.map((img) => img.id),
        }
      : {}),
    ...(remoteAttachments.length > 0 ? { attachments: remoteAttachments } : {}),
    ...(inlineImages.length > 0 ? { inlineImages } : {}),
    ...(msg.remotePayload ? { isRemote: true } : {}),
    ...(msg.fromVoice ? { fromVoice: true } : {}),
    ...(queueId ? { queueId } : {}),
  };
}

export function drainedUserRow(
  id: string,
  msg: DrainedQueuedMessage,
  anchor: string | undefined,
): TranscriptEntry {
  return {
    id,
    kind: "user",
    text: msg.fromVoice ? spokenRowText(msg.text) : msg.text,
    ...(anchor !== undefined ? { anchor } : {}),
    ...(msg.pastedImages && msg.pastedImages.length > 0
      ? {
          images: msg.pastedImages.map((img) => ({
            id: img.id,
            mediaType: img.mediaType,
            ...(img.localPath ? { localPath: img.localPath } : {}),
          })),
        }
      : {}),
  };
}
