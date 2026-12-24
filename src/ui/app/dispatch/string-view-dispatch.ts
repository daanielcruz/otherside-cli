import { emitPushEvent } from "@/backend/index.ts";
import { isLocalCommandInput } from "@/commands/dispatch.ts";
import { isImmediateSlash } from "@/commands/immediate.ts";
import {
  type PermissionResolver,
  runWithPermissionResolver,
} from "@/engine/agents/agent-context.ts";
import { endDynamicLoop } from "@/engine/background/loop/dynamic.ts";
import {
  formatForkSuccessFeedback,
  launchForkFromDirective,
} from "@/engine/background/subagents/fork/spawn-from-directive.ts";
import { createRunSkill, type RunSkillFn } from "@/engine/background/subagents/skill-runner.ts";
import * as backgroundControllers from "@/engine/background/tasks/background-controllers.ts";
import {
  launchWorkflow,
  waitForWorkflowSettlement,
} from "@/engine/background/workflows/runtime/launch/launcher.ts";
import {
  getRunningWorkflowByRunId,
  pauseWorkflowTask,
} from "@/engine/background/workflows/runtime/store/store.ts";
import { disableComputerUse } from "@/engine/computer-use/session.ts";
import type { Agent } from "@/engine/queue/index.ts";
import { resolvePermission } from "@/engine/queue/runtime/permission-resolution.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { createTurnLifecycle } from "@/engine/queue/runtime/turn/lifecycle.ts";
import { createSendNow } from "@/engine/queue/runtime/turn/send-now.ts";
import { createClearTranscript } from "@/engine/session/clear-transcript.ts";
import { nowIso, type Session, sessionBrokerStateKey } from "@/engine/session/index.ts";
import { letGoOfRemovedSignIns } from "@/engine/session/released-sign-ins.ts";
import { createResumeSession, type ResumeSessionFn } from "@/engine/session/resume.ts";
import {
  createRewindToTranscriptId,
  type RewindToTranscriptIdFn,
} from "@/engine/session/rewind.ts";
import { sessionMetaFromBrokerState } from "@/engine/session/state.ts";
import { createRecordProviderUsage } from "@/engine/session/usage/record-provider-usage.ts";
import { peek as peekPermission } from "@/kernel/channels/permission.ts";
import { registerWorkflowRecoverySession } from "@/kernel/channels/workflow-tasks.ts";
import { type UserConfig, updateConfig } from "@/kernel/config/config.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { createAutoClearDispatch } from "@/kernel/std/state/auto-clear-dispatch.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";
import { subscribeCredentialChanges } from "@/kernel/storage/credentials.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { reopenBtwTurn } from "@/store/btw-store/index.ts";
import { sessionTitleActions } from "@/store/index.ts";
import { setLiveOutputTokens } from "@/store/live-tokens/index.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { getPromptText, setPromptBashMode, setPromptText } from "@/store/prompt/index.ts";
import { getQueueMessages, type ScreeningFingerprint } from "@/store/queue-store/index.ts";
import {
  pendingBrokerMetaRef,
  suppressBrokerPersistenceRef,
} from "@/store/session-lifecycle/index.ts";
import { getTranscriptEntries } from "@/store/transcript/index.ts";
import { transcriptLiveStore } from "@/store/transcript/live.ts";
import {
  cancelTurnRef,
  compactRunningRef,
  generatorActiveRef,
  handleSlashRef,
  recordPanelCommitRef,
  requestBackgroundResumeRef,
  runningRef,
  runSubmittedTurnRef,
  skillAbortRef,
  submitPromptRef,
  turnStartedAtRef,
} from "@/store/turn-run/index.ts";
import {
  activeToolsRef,
  agentModelByCallIdRef,
  currentAgentCallIdRef,
  forkToCallIdRef,
  nextTranscriptId,
} from "@/store/turn-tracking/index.ts";
import { createAgentTranscriptHelpers } from "@/ui/app/agent-transcript.ts";
import { createBtwController } from "@/ui/app/controllers/btw.ts";
import { createThinkingStatusController } from "@/ui/app/controllers/thinking-status.ts";
import { createRequestBackgroundResume } from "@/ui/app/dispatch/background-resume.ts";
import { createCancelledInputRestore } from "@/ui/app/dispatch/cancelled-input-restore.ts";
import { showEscapedFailure } from "@/ui/app/dispatch/dismissible-error.ts";
import { createErrorPanels } from "@/ui/app/dispatch/error-panels.ts";
import { createForkEventRouter } from "@/ui/app/dispatch/fork-event-router.ts";
import { createPromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import {
  createEnterScreening,
  handedBackInput,
  screeningFingerprint,
} from "@/ui/app/dispatch/prompt-screening.ts";
import { waitingQueuedPrompts } from "@/ui/app/dispatch/send-now.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import { createApplySlashResult, createRecordPanelCommit } from "@/ui/app/dispatch/slash-result.ts";
import { stopLiveTurn } from "@/ui/app/dispatch/stop-turn.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import { createRunSubmittedTurn } from "@/ui/app/dispatch/submitted-turn.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import { submitToViewedAgent } from "@/ui/app/dispatch/viewed-agent-submit.ts";
import { createPendingInputDrainer } from "@/ui/app/drain/pending-input-drainer.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";
import { createQueueHelpers } from "@/ui/app/drain/queue.ts";
import { createUsageSetters } from "@/ui/app/usage-setters.ts";
import { expandPastedText } from "@/ui/input/paste/references.ts";
import { PromptNotices } from "@/ui/input/prompt-notices.ts";
import { findRewindCutIndex } from "@/ui/transcript/records/entry-builders.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { estimateTokens } from "@/ui/transcript/stats.ts";
import { createTranscriptSetters } from "@/ui/transcript/stream/setters.ts";

const AUTO_RESUME_HOLD_MS = 50;

export function shouldQueueSubmission(text: string, running: boolean): boolean {
  if (!running) return false;
  const trimmed = text.trim();
  return !trimmed.startsWith("/") || !isImmediateSlash(trimmed);
}

export interface StringViewDispatchDeps {
  session: Session;
  broker: Broker;
  agent: Agent;
  version: string;
  exit: () => void;
}

/**
 * Wires the prompt to a real model turn on the string-view renderer. It reuses the
 * shared turn runner (`createRunSubmittedTurn`) with the renderer-agnostic streaming
 * setters — which write the settled and live transcript stores the string view already
 * renders — so a submitted message runs a turn, streams into the transcript, and
 * settles. UI-only concerns (progress spinner, error/quota panels, agent nesting,
 * usage) are stubbed for now; the chrome that consumes them is ported separately.
 */
export interface StringViewDispatch {
  submit: (text: string) => void;
  /**
   * Aborts the in-flight turn (Ctrl+C mid-stream) and clears its live state.
   * Answers whether there was a turn to abort, so a caller that consumes the
   * key can tell acting apart from doing nothing.
   */
  cancel: () => boolean;
  /**
   * The send-now key: while a turn runs, what is queued goes now instead of after
   * it. Answers whether a turn was running to send into.
   */
  sendQueuedNow: () => boolean;
  /**
   * Ends a dynamic /loop the user interrupts, so no pending wakeup starts another
   * tick. Answers whether a wakeup was pending.
   */
  cancelLoop: () => boolean;
  requestBackgroundResume: () => void;
  backgroundCurrentTool: () => boolean;
  restoreQueued: () => string | null;
  rewindToTranscriptId: RewindToTranscriptIdFn;
  resumeSession: ResumeSessionFn;
  // Opener payloads for the credential overlays (login/logout). The flows
  // themselves touch credential material and are validated owner-side.
  broker: Broker;
  /** The session this dispatch runs turns for; overlays that act on it read it here. */
  session: Session;
  config: UserConfig;
  onConfigChange: (config: UserConfig) => void;
  dispose: () => void;
}

export function createStringViewSubmit(deps: StringViewDispatchDeps): StringViewDispatch {
  const { session, broker, agent } = deps;
  // The agent holds the config in force: startup's, until a directory move or a
  // live settings change replaces it. Everything here reads it through this.
  const currentConfig = (): UserConfig => agent.deps.config;
  const transcriptBatch = makeMacrotaskBatch();
  const setters = createTranscriptSetters(transcriptBatch);
  const turnGuard = new TurnGuard();
  const noop = (): void => {};
  // Frames are derived from stores, so session operations have no retained render surface to reset.
  const resetRenderSurface = noop;
  const setBusy = (busy: boolean): void => {
    dispatch({ type: "view/setBusy", busy });
  };
  const setProgressStartedAt = (startedAt: number | null): void => {
    dispatch({ type: "view/setProgressStartedAt", startedAt });
  };
  // The status line's context readout and the right-region token counter read the
  // usage slice; wire the turn runner's usage setters to it so both reflect the turn.
  const usageSetters = createUsageSetters();
  const setContextWarningSuppressed = (suppressed: boolean): void =>
    dispatch({ type: "view/setContextWarningSuppressed", suppressed });
  // Records each completed turn's provider usage into the store — the actual source of
  // the context readout. Without it the status line and token counter stay at zero.
  const recordProviderUsage = createRecordProviderUsage({
    session,
    setMainTokenTotals: usageSetters.setMainTokenTotals,
    setMainLastContext: usageSetters.setMainLastContext,
    setContextWarningSuppressed,
    setUsageByProvider: usageSetters.setUsageByProvider,
    setOfflineUsageByProvider: usageSetters.setOfflineUsageByProvider,
  });
  const btwController = createBtwController({
    session,
    currentRequestContext: () => makeRequestContext(agent.deps),
    currentConfig,
    recordProviderUsage,
  });
  // Clear and resume both call this before rebinding the mutable session's id.
  const runSessionFinalizers = (): void => {
    disableComputerUse(session.id);
    btwController.reset();
  };

  const thinkingStatus = createThinkingStatusController();

  // Queue a message submitted while a turn is streaming, and drain it after the turn.
  const pasteStoreRef = { current: createPasteStore(session.id) };
  // The prompt collapses a large/multiline paste into a `[Pasted text]` placeholder
  // backed by the active paste store, and the turn submission expands that same store.
  // Register this dispatch's store so both sides share it; resume re-registers its swap.
  setActivePasteStore(pasteStoreRef.current);
  const cancelledInputRestore = createCancelledInputRestore({
    session,
    turnGuard,
    hasDraft: () => getPromptText().length > 0,
    hasQueue: () => getQueueMessages().length > 0,
    isMainView: () => appStore.getState().view.viewingAgentId === null,
    getEntries: getTranscriptEntries,
    setTranscript: setters.setTranscript,
    restoreInput: (row, record) => {
      setPromptText(
        restoreQueuedEntry({
          id: row.id,
          text: row.text,
          expanded: row.text,
          pastedImages: record.pastedImages ?? [],
        }),
      );
      transcriptBatch.flushNow();
    },
  });
  const persistedSessionBrokerStateRef = { current: sessionBrokerStateKey(broker.read()) };
  const deactivateBrokerPersistence = broker.subscribe((next) => {
    const key = sessionBrokerStateKey(next);
    if (key === persistedSessionBrokerStateRef.current) return;
    persistedSessionBrokerStateRef.current = key;
    if (suppressBrokerPersistenceRef.current) return;
    const meta = sessionMetaFromBrokerState(session, next, nowIso());
    pendingBrokerMetaRef.current = meta;
    session.pendingMeta = meta;
  });
  // A sign-in removed while the session is open: the session lets it go at once.
  const deactivateSignInRelease = subscribeCredentialChanges(() => {
    void letGoOfRemovedSignIns(session, broker)
      .then((released) => {
        if (released) transcriptBatch.flushNow();
      })
      .catch(() => {});
  });
  const compactTerminalRef = { current: false };
  const { pushQueued, popAllQueued, restoreQueuedEntry, withdrawAllQueued, applyPendingChange } =
    createQueueHelpers({
      pasteStoreRef,
      session,
      broker,
      compactTerminalRef,
      currentConfig,
    });
  // What would screen a prompt sent now; a queued prompt's Enter-time answer is
  // trusted only while this still matches the one it was given under.
  const readScreening = (): ScreeningFingerprint =>
    screeningFingerprint(currentConfig(), broker.read().permissionMode);
  const postTurnDrain = createPostTurnDrain(readScreening);
  const promptHookGate = createPromptHookGate({
    currentConfig,
    setTranscript: setters.setTranscript,
  });
  // Plain messages queued while a turn runs join it after its next round of tool
  // results; the rest (commands, shell lines, input queued during its final reply)
  // goes through postTurnDrain once it ends.
  const pendingInputDrainer = createPendingInputDrainer({ promptHookGate, readScreening });

  // The running tool entry stashes its serialized call args in `text`; the
  // completed entry lifts that into `input`, which the header reads to show the
  // file path / line range / command. A stubbed writer left the args empty, so
  // Read/Edit/Bash headers rendered with no target. Share the store's call-id
  // route map so backgrounded-agent identities resolve the same as the observer.
  const agentTranscript = createAgentTranscriptHelpers({
    setTranscript: setters.setTranscript,
    agentModelByCallIdRef,
  });

  // A fork a slash command starts has no tool call and no live turn to carry
  // its events, so they are routed here instead — onto the same skill row and
  // the same agent-identity update the turn path writes.
  const { routeForkEvent } = createForkEventRouter({
    setTranscript: setters.setTranscript,
    forkToCallIdRef,
    agentModelByCallIdRef,
    setAgentNested: agentTranscript.setAgentNested,
    recordProviderUsage,
    broker,
  });

  // Slash commands: reuse the shared handler (createHandleSlash) with the real clear +
  // apply-result machinery; UI-chrome-only deps (busy/progress/finalizers/render-surface)
  // are stubbed until their surfaces are ported.
  const clearTranscript = createClearTranscript({
    session,
    broker,
    agent,
    sessionTitle: sessionTitleActions,
    createPasteStore,
    setTranscript: setters.setTranscript,
    setStreamingId: setters.setStreamingId,
    setStreamingText: setters.setStreamingText,
    setStreamingThinking: setters.setStreamingThinking,
    setStreamingCommittedLen: setters.setStreamingCommittedLen,
    setBusy,
    setProgressStartedAt,
    setProgressInputTokens: noop,
    setLiveOutputTokens,
    setMainLastContext: usageSetters.setMainLastContext,
    dispatch,
    transcriptBatch,
    resetRenderSurface,
    runSessionFinalizers,
    abortAllForkControllers: noop,
    runningRef,
    turnGuard,
    skillAbortRef,
    currentAgentCallIdRef,
    generatorActiveRef,
    compactTerminalRef,
    pasteStoreRef,
  });

  const rewindToTranscriptId = createRewindToTranscriptId({
    session,
    broker,
    agent,
    queueActions: { clear: withdrawAllQueued },
    getRuntimeConfig: currentConfig,
    setTranscript: setters.setTranscript,
    setMainLastContext: usageSetters.setMainLastContext,
    setPromptText,
    pasteStoreRef,
    suppressBrokerPersistenceRef,
    persistedSessionBrokerStateRef,
    pendingBrokerMetaRef,
    overlayStack,
    transcriptBatch,
    getTranscriptEntries,
    resetRenderSurface,
    findRewindCutIndex,
    estimateTokens,
  });
  const resumeSession = createResumeSession({
    session,
    broker,
    agent,
    sessionTitle: sessionTitleActions,
    createPasteStore,
    recordsToTranscript: sessionRecordsToTranscript,
    getRuntimeConfig: currentConfig,
    setTranscript: setters.setTranscript,
    setMainLastContext: usageSetters.setMainLastContext,
    setUsageByProvider: usageSetters.setUsageByProvider,
    setMainTokenTotals: usageSetters.setMainTokenTotals,
    pasteStoreRef,
    suppressBrokerPersistenceRef,
    persistedSessionBrokerStateRef,
    nextTranscriptId,
    transcriptBatch,
    runSessionFinalizers,
    resetRenderSurface,
  });

  // The runner needs the resume driver, which is built from the loop deps this
  // applier is part of; the ref closes that circle without duplicating either.
  const runSkillRef: MutableRef<RunSkillFn> = { current: async () => {} };
  const applySlashResult = createApplySlashResult({
    runSkill: (name, args, raw) => runSkillRef.current(name, args, raw),
    runningRef,
    applyPendingChange,
    nextTranscriptId,
    setTranscript: setters.setTranscript,
    agent,
    runSubmittedTurnRef,
    transcriptBatch,
    session,
    broker,
    afterTurn: (work) => turnGuard.afterTurn(work),
  });
  recordPanelCommitRef.current = createRecordPanelCommit(applySlashResult);

  const errorPanels = createErrorPanels({ overlayStack });
  const surfaceQuota = (_resetEpochMs: number | null, provider?: string): void => {
    overlayStack.open("quota", {
      onSwitchModel: () => {
        overlayStack.closeTop();
        overlayStack.open("model", { session, broker });
      },
      onDismiss: () => overlayStack.closeTop(),
      ...(provider !== undefined && isProviderId(provider) ? { provider } : {}),
    });
  };

  const turnLifecycle = createTurnLifecycle({
    runningRef,
    generatorActiveRef,
    compactRunningRef,
    turnStartedAtRef,
    setBusy,
    setProgressStartedAt,
    setLiveOutputTokens,
  });

  const unregisterWorkflowRecovery = registerWorkflowRecoverySession({
    context: () => makeRequestContext(agent.deps),
    resume: async (runId) => {
      const live = getRunningWorkflowByRunId(runId);
      if (live) {
        pauseWorkflowTask(live.id);
        await waitForWorkflowSettlement(live.id);
      }
      const resolver: PermissionResolver = (toolCall) =>
        resolvePermission(
          {
            agentDeps: agent.deps,
            injections: agent.injections,
            sessionAllowedToolPatterns: agent.sessionAllowedToolPatterns,
          },
          toolCall,
        );
      return runWithPermissionResolver(resolver, async () => {
        const outcome = await launchWorkflow(
          { resumeFromRunId: runId },
          { ...makeRequestContext(agent.deps), abortSignal: new AbortController().signal },
          `workflow-recovery-${runId}`,
        );
        if (!outcome.ok) throw new Error(outcome.error);
        return outcome.result.taskId;
      });
    },
  });

  const btwForkAnswer = (question: string, response: string): string | null => {
    const ctx: RequestContext = {
      ...makeRequestContext(agent.deps),
      parentMessages: [
        ...session.messages,
        { role: "user", content: [{ type: "text", text: question }] },
        { role: "assistant", content: [{ type: "text", text: response }] },
      ],
    };
    const resolver: PermissionResolver = (toolCall) =>
      resolvePermission(
        {
          agentDeps: agent.deps,
          injections: agent.injections,
          sessionAllowedToolPatterns: agent.sessionAllowedToolPatterns,
        },
        toolCall,
      );
    const result = launchForkFromDirective(question, ctx, resolver);
    return result === null ? null : formatForkSuccessFeedback(result);
  };
  const openBtwOverlay = (): void => {
    if (overlayStore.getState().openStack.at(-1)?.name === "btw") return;
    overlayStack.open("btw", {
      forkAnswer: btwForkAnswer,
      abortPending: btwController.abortPending,
    });
  };
  const enterBtwMode = (question: string): void => {
    void btwController.runBtwTurn(question);
    openBtwOverlay();
  };
  const reopenBtwMode = (): boolean => {
    if (reopenBtwTurn() === null) return false;
    openBtwOverlay();
    return true;
  };

  const loopDeps = {
    session,
    broker,
    agent,
    version: deps.version,
    exit: deps.exit,
    transcript: getTranscriptEntries(),
    mainLastContext: {},
    turnGuard,
    turnLifecycle,
    clearTranscript,
    applySlashResult,
    enterBtwMode,
    reopenBtwMode,
    slashLifecycle: { onSessionFinalize: noop },
    recordProviderUsage,
    pendingInputDrainer,
    postTurnDrain,
    pushQueued,
    agentBlockText: agentTranscript.agentBlockText,
    setAgentNested: agentTranscript.setAgentNested,
    setAgentBackgrounded: agentTranscript.setAgentBackgrounded,
    beginThinkingStatus: thinkingStatus.begin,
    endThinkingStatus: thinkingStatus.end,
    resetThinkingStatus: thinkingStatus.reset,
    transcriptBatch,
    setTranscript: setters.setTranscript,
    setStreamingId: setters.setStreamingId,
    setStreamingText: setters.setStreamingText,
    setStreamingThinking: setters.setStreamingThinking,
    setStreamingCommittedLen: setters.setStreamingCommittedLen,
    setCodexUsage: usageSetters.setCodexUsage,
    setMainTokenTotals: usageSetters.setMainTokenTotals,
    setMainLastContext: usageSetters.setMainLastContext,
    setProgressInputTokens: noop,
    setProgressStartedAt,
    setContextWarningSuppressed,
    setConfigInitialTab: noop,
    setLoginInitialProvider: noop,
    showDismissibleError: errorPanels.showDismissibleError,
    handleQuotaExhausted: surfaceQuota,
    showUnsupportedImageInput: noop,
    flushDeferredPersistence: async () => {},
    onTurnSettled: (generation: number) => {
      if (turnGuard.generation === generation) {
        dispatch({ type: "view/queryCompleted", at: Date.now() });
      }
      transcriptBatch.flushNow();
      cancelledInputRestore.finish(generation);
    },
    clearExitPending: noop,
    promptHistoryIndexRef: { current: null },
    pasteStoreRef,
  } as unknown as DispatchLoopDeps;

  // One resume driver for queued input, background results, and parked
  // notifications; it reserves the turn guard itself, so no caller starts a
  // second turn on top of one still unwinding.
  const requestBackgroundResume = createRequestBackgroundResume({
    ...loopDeps,
    autoResumeDispatch: createAutoClearDispatch({ holdMs: AUTO_RESUME_HOLD_MS }),
    getBgTasksOpen: () => false,
  });
  requestBackgroundResumeRef.current = requestBackgroundResume;
  // The skill runner reads the command's own frontmatter: an inline command
  // takes the shared turn funnel, a `context: fork` one runs as a subagent
  // under the shared abort handle, which is what Esc aborts.
  runSkillRef.current = createRunSkill({
    session,
    broker,
    agent,
    setTranscript: setters.setTranscript,
    skillAbortRef,
    turnGuard,
    runSubmittedTurnRef,
    requestBackgroundResumeRef,
    nextTranscriptId,
    routeForkEvent,
    turnLifecycle,
    emitPushEvent,
  });
  const handleSlash = createHandleSlash(loopDeps, requestBackgroundResume);
  handleSlashRef.current = handleSlash;
  const runSubmittedTurn = createRunSubmittedTurn(loopDeps, {
    handleSlash,
    requestBackgroundResume,
  });
  runSubmittedTurnRef.current = runSubmittedTurn;
  const submitPrompt = createSubmitPrompt({
    turnGuard,
    promptHookGate,
    runSubmittedTurn,
    handleSlash,
    requestBackgroundResume,
    showDismissibleError: errorPanels.showDismissibleError,
  });
  submitPromptRef.current = submitPrompt;
  const droppedPromptNotices = new PromptNotices(noop);
  const screenAtEnter = createEnterScreening({
    session,
    currentConfig,
    readScreening,
    handBack: (entry) => {
      setPromptBashMode(false);
      setPromptText(handedBackInput(getPromptText(), restoreQueuedEntry(entry)));
    },
    showNotice: (text) => droppedPromptNotices.show(text),
    showWarning: (text) =>
      setters.setTranscript((entries) => [
        ...entries,
        { id: nextTranscriptId("hook"), kind: "system", text },
      ]),
    requestBackgroundResume,
  });
  // A prompt typed while it cannot go yet waits in the queue with its hooks already
  // running; a command or shell line waits unscreened.
  const queueTyped = (text: string): void => {
    const entry = pushQueued(text);
    if (isLocalCommandInput(entry.expanded)) return;
    showEscapedFailure(screenAtEnter(entry), errorPanels.showDismissibleError);
  };
  const submitTyped = (text: string): Promise<void> =>
    submitPrompt({ text, enqueue: () => queueTyped(text) });

  const cancelLoop = (): boolean => {
    const cancelled = endDynamicLoop();
    if (cancelled === 0) return false;
    setters.setTranscript((t) => [
      ...t,
      {
        id: nextTranscriptId("sys"),
        kind: "system",
        text: "Loop stopped — the pending wakeup was cancelled.",
      },
    ]);
    return true;
  };

  // Esc stops a turn and says so; sending the queue now stops it without a word,
  // its reply kept as far as it got, because what is queued is its continuation.
  const stopTurn = ({ showFeedback }: { showFeedback: boolean }): boolean => {
    if (!turnGuard.active) return false;
    transcriptBatch.flushNow();
    const live = transcriptLiveStore.getState();
    const thinking = live.streamingThinking.trim();
    const entries =
      thinking.length > 0
        ? [
            ...getTranscriptEntries(),
            {
              id: nextTranscriptId("thinking_interrupted"),
              kind: "thinking" as const,
              text: thinking,
            },
          ]
        : getTranscriptEntries();
    const compactRunning = compactRunningRef.current;
    stopLiveTurn({
      session,
      turnGuard,
      agent,
      setters: {
        setTranscript: setters.setTranscript,
        setStreamingId: setters.setStreamingId,
        setStreamingText: setters.setStreamingText,
        setStreamingThinking: setters.setStreamingThinking,
        setStreamingCommittedLen: setters.setStreamingCommittedLen,
      },
      entries,
      live,
      route: broker.read(),
      showFeedback,
      compactRunning,
      nextId: nextTranscriptId,
      nowIso: nowIso(),
      prepareInputRestore: cancelledInputRestore.prepare,
      abortOwnedWork: () => {
        for (const callId of backgroundControllers.callIds()) {
          const controller = backgroundControllers.get(callId);
          if (controller && !controller.isBackgrounded()) controller.abort?.();
        }
        skillAbortRef.current?.abort("user-cancel");
      },
    });

    currentAgentCallIdRef.current = null;
    setLiveOutputTokens(0);
    setProgressStartedAt(null);
    // Two flags say "the leader is working" and both have to answer here: the
    // store one drives the terminal's own progress indicator, the generator one
    // draws the progress block. Leaving the generator flag to the turn's own
    // teardown would keep the block alive until the awaited turn settles, and a
    // tool the client cannot abort holds that for as long as its own deadline.
    setBusy(false);
    generatorActiveRef.current = false;
    dispatch({ type: "view/setRetryStatus", status: null });
    return true;
  };
  const cancelTurn = (): boolean => stopTurn({ showFeedback: true });
  cancelTurnRef.current = cancelTurn;
  const sendQueuedNow = createSendNow({
    liveTurnGeneration: () => turnGuard.runningGeneration,
    waitingPrompts: waitingQueuedPrompts,
    toolsRunning: () => activeToolsRef.current > 0,
    permissionPending: () => peekPermission() !== null,
    backgroundCurrentTool: () => agentTranscript.backgroundCurrentAgent("queued_input"),
    endTurnForQueuedInput: () => {
      stopTurn({ showFeedback: false });
    },
  });

  return {
    rewindToTranscriptId,
    resumeSession,
    broker,
    session,
    config: currentConfig(),
    onConfigChange: (next: UserConfig): void => {
      void updateConfig((cfg) => {
        Object.assign(cfg, next);
      });
    },
    submit: (text: string): void => {
      const trimmed = text.trim();
      if (trimmed.length === 0) return;
      if (trimmed.startsWith("/")) {
        // Slash commands govern the session, not the viewed thread — they keep
        // their global behavior even while an agent's document is open. A
        // command reads its arguments as text, so pasted text stands in for its
        // placeholder before the line is parsed.
        const command = expandPastedText(text, pasteStoreRef.current);
        if (shouldQueueSubmission(trimmed, turnGuard.active)) {
          queueTyped(text);
          return;
        }
        if (handleSlash(command)) return;
        if (runningRef.current) {
          queueTyped(text);
          return;
        }
        void submitTyped(text);
        return;
      }
      // An open agent document owns plain text: the header names it as the
      // addressee, so the message steers or re-runs THAT agent. Delivery is
      // independent of the main turn — steering never queues behind it.
      const steerOrSubmit = async (): Promise<void> => {
        const routed = await submitToViewedAgent(text, {
          agent,
          pasteStoreRef,
          showUndeliverable: (reason) => {
            setters.setTranscript((t) => [
              ...t,
              { id: nextTranscriptId("notice"), kind: "system", text: reason, isError: true },
            ]);
          },
        });
        if (routed) return;
        if (shouldQueueSubmission(trimmed, turnGuard.active) || runningRef.current) {
          queueTyped(text);
          return;
        }
        await submitTyped(text);
      };
      showEscapedFailure(steerOrSubmit(), errorPanels.showDismissibleError);
    },
    cancel: cancelTurn,
    sendQueuedNow,
    cancelLoop,
    requestBackgroundResume,
    backgroundCurrentTool: () => agentTranscript.backgroundCurrentAgent(),
    restoreQueued: popAllQueued,
    dispose: () => {
      if (requestBackgroundResumeRef.current === requestBackgroundResume) {
        requestBackgroundResumeRef.current = () => {};
      }
      runSessionFinalizers();
      unregisterWorkflowRecovery();
      deactivateBrokerPersistence();
      deactivateSignInRelease();
    },
  };
}
