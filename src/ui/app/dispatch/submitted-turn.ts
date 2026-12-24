import { emitPushEvent } from "@/backend/index.ts";
import { runAsMainAgent } from "@/engine/agents/agent-context.ts";
import { localWindowTurn } from "@/engine/computer-use/access.ts";
import { isWindowTaskContinuation } from "@/engine/computer-use/mission.ts";
import { forgetSpeech } from "@/engine/contract/defaults/speech-audio.ts";
import { extractBodyMessage } from "@/engine/providers/_shared/retry.ts";
import {
  hasPendingMetaMessages,
  markPreTurnMetaEntriesRecorded,
  peekPreTurnMetaEntries,
} from "@/engine/queue/meta-messages.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import type { TurnReservation } from "@/engine/queue/runtime/turn/guard.ts";
import { userContentParts } from "@/engine/queue/runtime/user-content-seam.ts";
import {
  type BashInputRun,
  bashRunResultMeta,
  bashTurnBlocks,
  bashTurnText,
  detachedCommandOf,
  promptInputModeOf,
  startDetachedCommand,
  stripBashPrefix,
} from "@/engine/queue/turn/bash-input.ts";
import {
  extractPastedImages,
  readsImages,
  resolveNonVisionImageBlocks,
} from "@/engine/queue/turn/input.ts";
import { runSessionTurn } from "@/engine/queue/turn/run-session.ts";
import {
  drainedUserRecord,
  drainedUserRow,
  makeTuiTurnObserver,
} from "@/engine/queue/turn/tui-observer.ts";
import { createTurnErrorSink } from "@/engine/queue/turn/turn-error.ts";
import { runTypedCommand, type TypedCommandRun } from "@/engine/queue/turn/typed-command.ts";
import {
  CONVERSATION_ENDED_MESSAGE,
  conversationEnded,
} from "@/engine/session/conversation-end.ts";
import {
  appendAiTitle,
  appendRecord,
  appendRecords,
  composeSessionTitle,
  LOCAL_COMMAND_CAVEAT,
  nowIso,
  type UserMessageRecord,
  unansweredUserSubmissionId,
} from "@/engine/session/index.ts";
import { markLastClient } from "@/engine/session/last-client.ts";
import { metaEntryRecords, metaMessageRecord } from "@/engine/session/meta-message.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { mergeContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import { classifyError, classifyProviderError } from "@/engine/transport/errors.ts";
import { spokenRowText } from "@/engine/voice/voice-chat.ts";
import { emitQueuedInputDrained } from "@/kernel/channels/session-events.ts";
import { RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import {
  type ContentBlock,
  isSpeechBlock,
  type Message,
  type ToolResultMeta,
  withoutSpeech,
} from "@/kernel/std/types/message.ts";
import { setActiveRewindTurn } from "@/kernel/storage/file-history.ts";
import {
  dispatch,
  getQueueMessages,
  sessionTitleActions,
  sessionTitleStore,
} from "@/store/index.ts";
import { setLiveOutputTokens } from "@/store/live-tokens/index.ts";
import { getTranscriptEntries } from "@/store/transcript/index.ts";
import {
  freezeObserverRef,
  generatorActiveRef,
  type HandleSlash,
  turnSeedRef,
  turnStartedAtRef,
} from "@/store/turn-run/index.ts";
import { compactTerminalRef, quotaHandledForTurnRef } from "@/store/turn-status/index.ts";
import {
  activeToolsRef,
  agentModelByCallIdRef,
  currentAgentCallIdRef,
  currentTurnPromptRef,
  currentTurnUserIdRef,
  forkActionRef,
  forkToCallIdRef,
  nextTranscriptId,
  turnHadVisibleOutputRef,
} from "@/store/turn-tracking/index.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import { withHookContext } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import { screeningFingerprint } from "@/ui/app/dispatch/prompt-screening.ts";
import type { DispatchLoop, DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import { queuedEntryWithdrawal } from "@/ui/app/drain/queue.ts";
import { runningBackgroundLabel } from "@/ui/app/status-text.ts";
import {
  pickVerbForTurn,
  stillRunningSuffix,
  turnCompletionText,
} from "@/ui/chrome/progress/index.ts";
import { expandToContentBlocks } from "@/ui/input/paste/references.ts";
import {
  askAnswerEntry,
  taskNoticeTextFromNotification,
} from "@/ui/transcript/records/entry-builders.ts";
import { SILENT_TOOL_NAMES } from "@/ui/transcript/records/from-records.ts";
import { estimateTokens } from "@/ui/transcript/stats.ts";

/**
 * A turn that ran to its end closes with the line naming how long it took, once it
 * showed anything: its last words still streaming, or rows it already settled, as when
 * a rejected call ends it.
 */
export function turnEndsWithCompletionLine(turn: {
  unflushedText: string;
  showedOutput: boolean;
}): boolean {
  return turn.unflushedText.trim().length > 0 || turn.showedOutput;
}

/** A turn whose input was accepted, as the bookkeeping that ends it needs it. */
interface AcceptedTurn {
  generation: number;
  /** The user row a rewind would cut at, while the turn runs. */
  rewindTurnId: string | null;
  flushUsage: () => void;
}

function formatTurnError(err: unknown): string {
  if (!err || typeof err !== "object") {
    return err instanceof Error ? err.message : String(err);
  }
  const obj = err as { status?: unknown; body?: unknown; message?: unknown };
  const status = typeof obj.status === "number" ? obj.status : null;
  const body = typeof obj.body === "string" ? obj.body : "";
  const parsed = body ? extractBodyMessage(body) : null;
  const message = parsed ?? (typeof obj.message === "string" ? obj.message : String(err));
  return status !== null ? `HTTP ${status}: ${message}` : message;
}

// A paired device's `!` line is never a shell command on this machine: it reaches
// the model as the text it sent, whether it arrived idle or waited in the queue.
// Work a voice model hands over is never one either.
function isTypedHere(opts: Parameters<DispatchLoop["runSubmittedTurn"]>[1]): boolean {
  if (opts?.isRemote || opts?.fromVoice) return false;
  return !opts?.queuedEntries?.some((entry) => entry.origin === "paired-device");
}

function bashInputRow(id: string, command: string, resultMeta: ToolResultMeta): TranscriptEntry {
  return { id, kind: "bash_input", text: command, resultMeta };
}

// The row a `!` command opened while it ran settles in place.
function settleRow(entries: readonly TranscriptEntry[], row: TranscriptEntry): TranscriptEntry[] {
  const index = entries.findIndex((entry) => entry.id === row.id);
  if (index === -1) return [...entries, row];
  const next = [...entries];
  next[index] = row;
  return next;
}

function withLiveOutput(
  entries: readonly TranscriptEntry[],
  id: string,
  text: string,
): readonly TranscriptEntry[] {
  const index = entries.findIndex((entry) => entry.id === id);
  const entry = entries[index];
  if (entry === undefined || entry.resultMeta !== undefined || entry.liveOutput === text) {
    return entries;
  }
  const next = [...entries];
  next[index] = { ...entry, liveOutput: text };
  return next;
}

export function createRunSubmittedTurn(
  deps: DispatchLoopDeps,
  wiring: {
    handleSlash: HandleSlash;
    requestBackgroundResume: () => void;
  },
): DispatchLoop["runSubmittedTurn"] {
  const {
    session,
    broker,
    agent,
    transcript,
    turnGuard,
    turnLifecycle,
    recordProviderUsage,
    pendingInputDrainer,
    postTurnDrain,
    agentBlockText,
    setAgentNested,
    setAgentBackgrounded,
    beginThinkingStatus,
    endThinkingStatus,
    resetThinkingStatus,
    transcriptBatch,
    setTranscript,
    setStreamingId,
    setStreamingText,
    setStreamingThinking,
    setStreamingCommittedLen,
    setCodexUsage,
    setMainTokenTotals,
    setMainLastContext,
    setProgressInputTokens,
    setProgressStartedAt,
    setContextWarningSuppressed,
    showDismissibleError,
    handleQuotaExhausted,
    showUnsupportedImageInput,
    flushDeferredPersistence,
    pasteStoreRef,
  } = deps;
  const { handleSlash, requestBackgroundResume } = wiring;

  const maybeGenerateSessionTitle = (text: string): void => {
    if (sessionTitleStore.getState().attempted) return;
    sessionTitleActions.setAttempted(true);
    const forSessionId = session.id;
    const state = broker.read();
    void composeSessionTitle(
      {
        provider: state.provider,
        model: state.model,
        effort: state.effort,
        fastMode: state.fastMode,
        permissionMode: state.permissionMode,
        sessionId: forSessionId,
        cwd: session.cwd,
      },
      text,
    ).then((title) => {
      if (session.id !== forSessionId) return;
      if (title === null) {
        sessionTitleActions.setAttempted(false);
        return;
      }
      sessionTitleActions.setTitle(title);
      void appendAiTitle(session.storageCwd, forSessionId, title);
    });
  };

  // A command with no reply coming, one left running in the background or one the
  // user stopped, joins the conversation for the model's next turn instead of
  // starting one. Like a local command, it is led by the caveat so the model does
  // not answer it unasked. Answers whether it joined.
  const recordUnansweredCommand = async (
    command: string,
    run: BashInputRun,
    accept: () => boolean,
    opts: Parameters<DispatchLoop["runSubmittedTurn"]>[1],
  ): Promise<boolean> => {
    const ts = nowIso();
    const commandRecords = [LOCAL_COMMAND_CAVEAT, bashTurnText(command, run)].map((content) =>
      metaMessageRecord(content, ts, broker.read()),
    );
    const withdrawals = (opts?.queuedEntries ?? []).map(queuedEntryWithdrawal);
    let accepted = false;
    await appendRecords(session, [...withdrawals, ...commandRecords], {
      accept: () => {
        accepted = accept();
        return accepted;
      },
    });
    if (!accepted) return false;
    session.messages.push(
      ...commandRecords.map(
        (record): Message => ({ role: "user", content: [{ type: "text", text: record.content }] }),
      ),
    );
    return true;
  };

  // A command still running in the background has nothing to answer yet.
  const recordBackgroundCommand = async (
    command: string,
    run: BashInputRun,
    row: TranscriptEntry,
    reservation: TurnReservation,
    opts: Parameters<DispatchLoop["runSubmittedTurn"]>[1],
  ): Promise<boolean> => {
    const accepted = await recordUnansweredCommand(
      command,
      run,
      () => {
        if (!turnGuard.owns(reservation)) return false;
        if (opts?.canAccept && !opts.canAccept()) return false;
        opts?.onAccepted?.();
        return true;
      },
      opts,
    );
    if (!accepted) return false;
    setTranscript((entries) => settleRow(entries, row));
    turnGuard.cancelReservation(reservation);
    deps.onTurnSettled?.(turnGuard.generation);
    requestBackgroundResume();
    return true;
  };

  // A command the user stopped ran as far as it got, so its queued line never runs
  // again. The stop already let the next turn start: what it printed waits for no
  // turn to be running before it joins the conversation.
  const recordStoppedCommand = (
    command: string,
    typed: TypedCommandRun,
    rowId: string,
    opts: Parameters<DispatchLoop["runSubmittedTurn"]>[1],
  ): Promise<void> => {
    opts?.onAccepted?.();
    setTranscript((entries) => settleRow(entries, bashInputRow(rowId, command, typed.resultMeta)));
    return turnGuard.afterTurn(async () => {
      if (await recordUnansweredCommand(command, typed.run, () => true, opts)) {
        requestBackgroundResume();
      }
    });
  };

  // While a `!` command runs it is the running turn: the background key and the
  // interrupt reach it, and its row shows its progress the way a Bash call's does.
  const runTypedCommandRow = async (command: string, rowId: string): Promise<TypedCommandRun> => {
    const startedAt = Date.now();
    setTranscript((entries) => [
      ...entries,
      { id: rowId, kind: "bash_input", text: command, startedAt },
    ]);
    turnLifecycle.beginTurn("turn", { startedAt });
    let ended = false;
    // Work begun since, the reply this command hands over to or a turn started
    // once the user stopped it, owns the running state from then on.
    const end = (): void => {
      if (ended) return;
      ended = true;
      if (turnStartedAtRef.current === startedAt && turnGuard.runningGeneration === null) {
        turnLifecycle.endTurn("turn");
      }
    };
    try {
      return await runTypedCommand(command, makeRequestContext(agent.deps), {
        callId: crypto.randomUUID(),
        onProgress: (text) => setTranscript((entries) => withLiveOutput(entries, rowId, text)),
        onInterrupt: end,
      });
    } finally {
      end();
    }
  };

  const runClaimedTurn = async (
    text: string,
    opts?: Parameters<DispatchLoop["runSubmittedTurn"]>[1],
  ): Promise<void> => {
    const reservation = turnGuard.claim(opts?.reservation);
    if (!reservation) return;
    // Set by acceptance and the setup after it; once a generation is accepted,
    // every exit, a throw included, ends the turn it began.
    let acceptedGeneration: number | null = null;
    let activeRewindTurnId: string | null = null;
    let flushTurnUsage: () => void = () => {};
    // The row a `!` command opened, until it settles; input that never joins the
    // conversation leaves no row behind.
    let openBashRowId: string | null = null;
    try {
      if (conversationEnded(session)) {
        setTranscript((entries) => [
          ...entries,
          { id: nextTranscriptId("notice"), kind: "system", text: CONVERSATION_ENDED_MESSAGE },
        ]);
        return;
      }
      await flushDeferredPersistence();
      if (!turnGuard.owns(reservation)) return;
      dispatch({ type: "view/setRetryStatus", status: null });
      const turnState = broker.read();
      const isResume = text.length === 0 && !opts?.queuedEntries?.length;
      const submissionId = isResume ? unansweredUserSubmissionId(session) : crypto.randomUUID();
      if (isResume) {
        const pendingInjections = agent.injections.peek();
        for (const injection of pendingInjections) {
          if (injection.trimStart().startsWith("<task-notification>")) {
            const noticeId = nextTranscriptId("notice");
            setTranscript((t) => [
              ...t,
              {
                id: noticeId,
                kind: "task_notice",
                text: taskNoticeTextFromNotification(injection),
                isError: /<status>(?:error|failed)<\/status>/.test(injection),
              },
            ]);
          }
        }
      }
      const userId = nextTranscriptId("u");
      turnHadVisibleOutputRef.current = false;
      quotaHandledForTurnRef.current = false;
      if (!isResume) {
        compactTerminalRef.current = false;
      }
      // A `!` bash-mode submission typed here runs the command locally first. One
      // that finishes in the foreground then proceeds as a normal model turn whose
      // user message carries the wrapped command/stdout/stderr blocks; one moved to
      // the background or stopped starts no reply. The command never throws (a
      // failure to start arrives as stderr), so the guard claimed above stays safe
      // across the await.
      const bashCommand =
        !isResume && !opts?.blocks && isTypedHere(opts) && promptInputModeOf(text) === "bash"
          ? stripBashPrefix(text)
          : null;
      let typedCommand: TypedCommandRun | null = null;
      if (bashCommand !== null) {
        const detached = detachedCommandOf(bashCommand);
        if (detached !== null) {
          const run = startDetachedCommand(detached);
          const row = bashInputRow(nextTranscriptId("u"), bashCommand, bashRunResultMeta(run));
          await recordBackgroundCommand(bashCommand, run, row, reservation, opts);
          return;
        }
        openBashRowId = userId;
        const typed = await runTypedCommandRow(bashCommand, userId);
        if (typed.outcome === "interrupted") {
          openBashRowId = null;
          await recordStoppedCommand(bashCommand, typed, userId, opts);
          return;
        }
        if (!turnGuard.owns(reservation)) return;
        if (typed.outcome === "backgrounded") {
          const row = bashInputRow(userId, bashCommand, typed.resultMeta);
          if (await recordBackgroundCommand(bashCommand, typed.run, row, reservation, opts)) {
            openBashRowId = null;
          }
          return;
        }
        typedCommand = typed;
      }
      const queuedMessages = opts?.queuedEntries?.map((entry) => {
        let content = entry.blocks
          ? { blocks: entry.blocks, text: entry.expanded }
          : expandToContentBlocks(entry.expanded, pasteStoreRef.current, session.id);
        if (bashCommand !== null && typedCommand !== null) {
          content = {
            blocks: bashTurnBlocks(bashCommand, typedCommand.run),
            text: bashTurnText(bashCommand, typedCommand.run),
          };
        }
        const pastedImages =
          entry.pastedImages ??
          extractPastedImages(entry.expanded, pasteStoreRef.current).pastedImages;
        return {
          text: content.text,
          blocks: withHookContext(content.blocks, entry.hookContext ?? []),
          queueId: entry.id,
          pastedImages,
          remotePayload: entry.remotePayload,
        };
      });
      const queuedParts = userContentParts(queuedMessages?.map((message) => message.blocks) ?? []);
      let expanded: { blocks: ContentBlock[]; text: string };
      if (queuedMessages?.length) {
        // Each queued prompt is its own message, joined into one request.
        expanded = {
          blocks: queuedParts.flat(),
          text: queuedMessages.map((message) => message.text).join("\n"),
        };
      } else if (bashCommand !== null && typedCommand !== null) {
        expanded = {
          blocks: bashTurnBlocks(bashCommand, typedCommand.run),
          text: bashTurnText(bashCommand, typedCommand.run),
        };
      } else {
        expanded = opts?.blocks
          ? { blocks: opts.blocks, text }
          : opts?.fromVoice
            ? { blocks: [{ type: "text", text }], text }
            : expandToContentBlocks(text, pasteStoreRef.current, session.id);
      }
      const inlineImageBlocks = expanded.blocks.filter((b: ContentBlock) => b.type === "image");
      const handlesImageInput = readsImages(turnState, agent.deps.config);
      if (inlineImageBlocks.length > 0 && !handlesImageInput) {
        showUnsupportedImageInput(turnState.provider);
        turnGuard.cancelReservation(reservation);
        return;
      }
      const expandedText = expanded.text.length > 0 ? expanded.text : text;
      if (opts?.restoreEntryId !== undefined) {
        currentTurnPromptRef.current = expandedText;
        currentTurnUserIdRef.current = opts.restoreEntryId;
      } else {
        currentTurnPromptRef.current = isResume ? null : expandedText;
        currentTurnUserIdRef.current = isResume ? null : userId;
      }
      // Every refusal comes before the generation is claimed, so refused input
      // leaves no turn behind.
      const accept = (): boolean => {
        if (!turnGuard.owns(reservation)) return false;
        if (opts?.canAccept && !opts.canAccept()) return false;
        acceptedGeneration = turnGuard.begin(reservation);
        if (acceptedGeneration === null) return false;
        opts?.onAccepted?.();
        markLastClient(session);
        return true;
      };
      if (queuedMessages?.length) {
        const records = queuedMessages.map((message, index) => ({
          ...drainedUserRecord(message, turnState),
          modelContent: queuedParts[index] ?? [],
          ...(submissionId ? { submissionId } : {}),
        }));
        // Withdrawals go first, so the batch's records stay the last unanswered input
        // a retry from the error panel re-sends with its submission identity.
        const withdrawals = (opts?.withdrawnEntries ?? []).map(queuedEntryWithdrawal);
        await appendRecords(session, [...withdrawals, ...records], { accept });
        if (acceptedGeneration === null || turnGuard.generation !== acceptedGeneration) return;
        const rows = queuedMessages.map((message, index) => {
          session.append("user_input", { text: message.text });
          const id = index === 0 ? userId : nextTranscriptId("u");
          const anchor = records[index]?.uuid;
          if (bashCommand !== null && typedCommand !== null) {
            return {
              ...bashInputRow(id, bashCommand, typedCommand.resultMeta),
              ...(anchor ? { anchor } : {}),
            };
          }
          return drainedUserRow(id, message, anchor);
        });
        setTranscript((entries) => rows.reduce(settleRow, entries));
        openBashRowId = null;
        emitQueuedInputDrained(queuedMessages);
      } else if (!isResume) {
        session.append("user_input", { text: expandedText });
        const extracted = opts?.fromVoice
          ? { pastedImages: [], imagePasteIds: [] }
          : extractPastedImages(text, pasteStoreRef.current);
        const pastedImages = opts?.pastedImages ?? extracted.pastedImages;
        const imagePasteIds =
          opts?.pastedImages?.map((image) => image.id) ?? extracted.imagePasteIds;
        const deliveredBlocks = withHookContext(
          withoutSpeech(expanded.blocks),
          opts?.additionalContext ?? [],
        );
        const matchesPlainText =
          deliveredBlocks.length === 1 &&
          deliveredBlocks[0]?.type === "text" &&
          deliveredBlocks[0].text === expandedText &&
          deliveredBlocks[0].reminder_type === undefined &&
          inlineImageBlocks.length === 0;
        const userRecord: UserMessageRecord = {
          type: "user_message",
          ts: nowIso(),
          content: expandedText,
          ...(matchesPlainText ? {} : { modelContent: deliveredBlocks }),
          ...(submissionId ? { submissionId } : {}),
          provider: turnState.provider,
          model: turnState.model,
          permissionMode: turnState.permissionMode,
          ...(pastedImages.length > 0 ? { pastedImages, imagePasteIds } : {}),
          ...(inlineImageBlocks.length > 0 ? { inlineImages: inlineImageBlocks } : {}),
          ...(opts?.isRemote ? { isRemote: true } : {}),
          ...(opts?.fromVoice ? { fromVoice: true } : {}),
          ...(opts?.queueId ? { queueId: opts.queueId } : {}),
          ...(expanded.blocks.some(isSpeechBlock) ? { speechAttached: true } : {}),
        };
        const preTurnEntries = peekPreTurnMetaEntries(session.id);
        if (preTurnEntries.length > 0) {
          const preTurnRecords = metaEntryRecords(preTurnEntries, userRecord.ts, turnState);
          await appendRecords(session, [...preTurnRecords, userRecord], { accept });
        } else {
          await appendRecord(session, userRecord, { accept });
        }
        if (acceptedGeneration === null || turnGuard.generation !== acceptedGeneration) return;
        if (preTurnEntries.length > 0) {
          markPreTurnMetaEntriesRecorded(session.id, preTurnEntries.length);
        }
        if (currentTurnUserIdRef.current === userId && !opts?.suppressUserTranscript) {
          const row: TranscriptEntry =
            bashCommand !== null && typedCommand !== null
              ? {
                  ...bashInputRow(userId, bashCommand, typedCommand.resultMeta),
                  ...(typeof userRecord.uuid === "string" ? { anchor: userRecord.uuid } : {}),
                }
              : {
                  id: userId,
                  kind: "user" as const,
                  text: opts?.fromVoice ? spokenRowText(expandedText) : expandedText,
                  ...(typeof userRecord.uuid === "string" ? { anchor: userRecord.uuid } : {}),
                  ...(pastedImages.length > 0
                    ? {
                        images: pastedImages.map((img) => ({
                          id: img.id,
                          mediaType: img.mediaType,
                          ...(img.localPath ? { localPath: img.localPath } : {}),
                        })),
                      }
                    : {}),
                };
          setTranscript((t) => settleRow(t, row));
          openBashRowId = null;
        }
        if (
          !opts?.suppressUserTranscript &&
          bashCommand === null &&
          !expandedText.startsWith("/")
        ) {
          maybeGenerateSessionTitle(expandedText);
        }
      }
      if (isResume && !accept()) return;
      if (acceptedGeneration === null) return;
      activeRewindTurnId = isResume ? null : userId;
      if (activeRewindTurnId !== null) setActiveRewindTurn(session.id, activeRewindTurnId);

      const startId = `a_${session.eventSeq}_0`;
      setStreamingId(startId);
      setStreamingText("");
      setStreamingThinking("");
      setStreamingCommittedLen(0);
      dispatch({
        type: "view/setTurnVerb",
        verb: pickVerbForTurn(turnSeedRef.current),
      });
      dispatch({ type: "view/setTurnTipIndex", index: turnSeedRef.current });
      turnSeedRef.current += 1;
      const turnStartedAt = Date.now();
      turnStartedAtRef.current = turnStartedAt;
      const turnInputEstimate = isResume
        ? 0
        : estimateTokens([...transcript, { id: userId, kind: "user", text: expandedText }], "");
      setProgressInputTokens(0);
      setLiveOutputTokens(0);
      dispatch({ type: "view/setSpinnerMode", mode: "requesting" });
      activeToolsRef.current = 0;
      resetThinkingStatus();
      turnLifecycle.beginTurn("turn", { startedAt: turnStartedAt });

      const generation = acceptedGeneration;
      void import("@/backend/index.ts")
        .then((backend) => {
          if (turnGuard.generation === generation) backend.setSessionStatus("streaming");
        })
        .catch(() => {});
      let settleFailedReply: () => Promise<unknown> = async () => {};
      let pendingReplyText: () => string = () => "";
      const reportTurnError = createTurnErrorSink({
        session,
        provider: turnState.provider,
        model: turnState.model,
        isCurrent: () => turnGuard.generation === generation,
        settleReply: () => settleFailedReply(),
        setTranscript,
        emitPushEvent,
      });
      try {
        generatorActiveRef.current = true;
        const {
          observer: turnObserver,
          flushAssistant,
          settleLiveReply,
          flushTurnEnd,
          freeze: freezeObserver,
          dropUnstartedRows,
          snapshot,
        } = makeTuiTurnObserver({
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
          silentToolNames: SILENT_TOOL_NAMES,
          dispatch,
          setLiveOutputTokens,
          emitPushEvent,
        });
        settleFailedReply = flushAssistant;
        pendingReplyText = () => {
          const { acc, accThinking } = snapshot();
          return acc + accThinking;
        };
        flushTurnUsage = flushTurnEnd;
        freezeObserverRef.current = freezeObserver;
        agent.setPendingUserInputDrainer(() =>
          pendingInputDrainer({
            session,
            turnState,
            settleLiveReply,
            isCurrent: () => turnGuard.generation === generation,
          }),
        );
        if (turnGuard.generation !== generation) return;
        // Image preparation is part of the accepted turn: its input is durable and
        // visible, and cancellation and retry feedback have the same owner as the reply.
        const inputController = new AbortController();
        agent.activeAbortController = inputController;
        let resolvedBlocks: ContentBlock[];
        try {
          resolvedBlocks = await resolveNonVisionImageBlocks({
            blocks: expanded.blocks,
            text: expandedText,
            turnState,
            session: { id: session.id, cwd: session.cwd },
            config: agent.deps.config,
            abortSignal: inputController.signal,
            onRetryStatus: (event) => {
              if (turnGuard.generation === generation && !inputController.signal.aborted)
                return turnObserver.retry_status?.(event);
            },
          });
        } finally {
          if (agent.activeAbortController === inputController) agent.activeAbortController = null;
        }
        if (turnGuard.generation !== generation || inputController.signal.aborted) return;
        dispatch({ type: "view/setRetryStatus", status: null });
        const turnBlocks = withHookContext(resolvedBlocks, opts?.additionalContext ?? []);
        const directive = opts?.workflowRequested
          ? { workflowRequested: true as const }
          : undefined;
        session.pendingUserSubmissionId = submissionId;
        try {
          await runSessionTurn(agent.runTurn(turnBlocks, directive), turnObserver);
        } finally {
          if (turnGuard.generation === generation) dropUnstartedRows();
          if (session.pendingUserSubmissionId === submissionId)
            session.pendingUserSubmissionId = null;
          forgetSpeech(session.messages);
        }
        if (turnGuard.generation === generation) generatorActiveRef.current = false;
        const { sawUsageEvent, progressState } = snapshot();
        if (!sawUsageEvent && turnGuard.generation === generation) {
          const estimatedOutputTokens = Math.round(progressState.responseChars / 4);
          recordProviderUsage(
            turnState.provider,
            turnState.model,
            turnInputEstimate,
            estimatedOutputTokens,
            0,
            0,
            0,
            { estimated: true },
          );
        }
      } catch (err) {
        if (turnGuard.generation === generation) {
          generatorActiveRef.current = false;
          const msg = formatTurnError(err);
          const detailed = classifyProviderError(err, {
            attempt: 1,
            provider: turnState.provider,
            model: turnState.model,
          });
          const meta =
            err instanceof RequestRetryExhaustedError
              ? err.meta
              : classifyError({
                  err,
                  decision: detailed,
                  provider: turnState.provider,
                  model: turnState.model,
                  attempt: 1,
                  source: "stream-retry",
                });
          dispatch({ type: "view/setRetryStatus", status: null });
          await reportTurnError({ message: msg, meta });
          if (meta.errorClass !== "subagent-background") turnHadVisibleOutputRef.current = true;
        }
      } finally {
        if (
          turnGuard.generation === generation &&
          turnEndsWithCompletionLine({
            unflushedText: pendingReplyText(),
            showedOutput: turnHadVisibleOutputRef.current,
          })
        ) {
          await settleFailedReply();
          if (turnGuard.generation === generation) {
            const startedAt = turnStartedAtRef.current;
            const elapsedMs = startedAt !== null ? Date.now() - startedAt : 0;
            setTranscript((entries) => [
              ...entries,
              {
                id: nextTranscriptId("turn_done"),
                kind: "compact_done",
                text:
                  turnCompletionText(elapsedMs, new Date()) +
                  stillRunningSuffix(runningBackgroundLabel()),
                muted: true,
                endsTurn: true,
              },
            ]);
          }
        }
      }
    } finally {
      const unsettledRowId = openBashRowId;
      if (unsettledRowId !== null) {
        setTranscript((entries) => entries.filter((entry) => entry.id !== unsettledRowId));
      }
      turnGuard.cancelReservation(reservation);
      if (acceptedGeneration !== null) {
        await endAcceptedTurn({
          generation: acceptedGeneration,
          rewindTurnId: activeRewindTurnId,
          flushUsage: flushTurnUsage,
        });
      }
    }
  };

  // The one way an accepted turn ends, however it got there: completed, failed,
  // cancelled, or thrown out of its setup. The guard settles even when clearing
  // the turn's state throws, so the next prompt or queued batch never waits for Esc.
  const endAcceptedTurn = async (turn: AcceptedTurn): Promise<void> => {
    const { generation } = turn;
    try {
      turn.flushUsage();
      if (turnGuard.generation === generation) freezeObserverRef.current = null;
      // Ownership check: if the generation has moved on, a NEWER turn is already
      // live (a stalled cancelled-turn teardown raced a promotion) — clearing
      // these here would clobber ITS streaming state. A cancelled turn's own
      // streaming state was already cleared by stageCancelTurn/the grace timer,
      // so skipping here loses nothing for that case.
      if (turnGuard.generation === generation) {
        dispatch({ type: "view/setRetryStatus", status: null });
        setStreamingId(null);
        setStreamingText("");
        setStreamingThinking("");
        setStreamingCommittedLen(0);
      }
      // Turn-scoped Agent bookkeeping: per-tool entries are dropped on
      // tool_dispatch_complete/backgrounded, but a cancelled or errored turn can
      // abort an in-flight Agent tool before that fires, orphaning its entry.
      // Turns are serialised and the loop has stopped by the finally, so any
      // remainder is dead — clear it. (forkToCallIdRef is left alone: a
      // backgrounded fork keeps its entry until its own fork_complete.)
      if (turnGuard.generation === generation || !turnGuard.active) {
        agentModelByCallIdRef.current.clear();
        forkActionRef.current.clear();
        if (turn.rewindTurnId !== null) setActiveRewindTurn(session.id, null);
      }
    } finally {
      const isLiveTurn = turnGuard.settle(generation);
      deps.onTurnSettled?.(generation);
      if (!turnGuard.active) {
        currentTurnPromptRef.current = null;
        currentTurnUserIdRef.current = null;
        turnHadVisibleOutputRef.current = false;
        quotaHandledForTurnRef.current = false;
        turnLifecycle.endTurn("turn");
        // Queued input whose hooks still run holds the queue: nothing is selected,
        // and the session is idle until that answer releases it.
        const continuation = getQueueMessages().length > 0 ? postTurnDrain() : null;
        if (continuation !== null && continuation.nextText !== null) {
          await promoteContinuation(continuation);
        } else if (isLiveTurn) {
          void import("@/backend/index.ts")
            .then((backend) => {
              if (!turnGuard.active) backend.setSessionStatus("idle");
            })
            .catch(() => {});
          requestBackgroundResume();
        }
      }
    }
  };

  // A session turn can be woken from inside a helper agent's async scope (its
  // completion arms the resume timer); the turn itself always runs as the session.
  const runSubmittedTurn: DispatchLoop["runSubmittedTurn"] = (text, opts) => {
    const paired =
      opts?.isRemote || opts?.queuedEntries?.some((entry) => entry.origin === "paired-device");
    const windowContinuation =
      !text.trim() &&
      !opts?.queuedEntries?.length &&
      !opts?.suppressUserTranscript &&
      agent.injections.peek().length === 0 &&
      !hasPendingMetaMessages(session.id) &&
      isWindowTaskContinuation(session.id);
    const local =
      !paired && (Boolean(text.trim()) || windowContinuation)
        ? { sessionId: session.id, record: recordProviderUsage }
        : undefined;
    return localWindowTurn.run(local, () => runAsMainAgent(() => runClaimedTurn(text, opts)));
  };

  // Defined after runSubmittedTurn so it can close over it for recursive
  // promotion; only invoked once module setup completes, so the forward
  // reference is safe.
  const promoteContinuation = createPromoteContinuation({
    session,
    turnGuard,
    acknowledgeCommand: (queueId, text) => {
      void appendRecord(session, { type: "injection_dequeued", ts: nowIso(), text, queueId }).catch(
        () => {},
      );
    },
    currentConfig: () => agent.deps.config,
    readScreening: () => screeningFingerprint(agent.deps.config, broker.read().permissionMode),
    setTranscript,
    handleSlash,
    runSubmittedTurn,
    requestBackgroundResume,
    showDismissibleError,
  });

  return runSubmittedTurn;
}
