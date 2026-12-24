import { randomUUID } from "node:crypto";
import { rebindSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import { stopBackgroundMcpCalls } from "@/engine/mcp/auto-background.ts";
import type { Agent } from "@/engine/queue/index.ts";
import { invalidateGitStatus } from "@/engine/queue/runtime/git-status.ts";
import { retireSessionGoal } from "@/engine/queue/runtime/goal-after-turn.ts";
import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { holdTranscriptUntilFirstTurn } from "@/engine/session/append.ts";
import { estimateHarnessTokens } from "@/engine/session/compact/harness-baseline.ts";
import { clearLastUsage } from "@/engine/session/compact/last-usage.ts";
import { cleanupSessionHeapState } from "@/engine/session/finalize.ts";
import { type Session, sessionMetaFromBrokerState } from "@/engine/session/index.ts";
import { nowIso } from "@/engine/session/record/schema.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import {
  claimSession,
  isOwnEntry,
  liveSessionEntry,
  releaseSession,
} from "@/engine/session/registry.ts";
import { SessionHeldError, type SessionTitleSink } from "@/engine/session/resume.ts";
import type { ContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import { cleanupConversationShells } from "@/engine/tools/builtins/background.ts";
import { clearMainDiscoveredTools } from "@/engine/tools/deferred.ts";
import { initScratchpadDir } from "@/harness/routines/scratchpad.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";

export interface ClearTranscriptDeps {
  session: Session;
  broker: BrokerHandle;
  agent: Agent;
  sessionTitle: SessionTitleSink;
  createPasteStore: (sessionId: string) => PasteStore;
  setTranscript: (
    value:
      | readonly TranscriptEntry[]
      | ((prev: readonly TranscriptEntry[]) => readonly TranscriptEntry[]),
  ) => void;
  setStreamingId: (id: string | null) => void;
  setStreamingText: (text: string) => void;
  setStreamingThinking: (text: string) => void;
  setStreamingCommittedLen: (value: number) => void;
  setBusy: (busy: boolean) => void;
  setProgressStartedAt: (at: number | null) => void;
  setProgressInputTokens: (tokens: number) => void;
  setLiveOutputTokens: (tokens: number) => void;
  setMainLastContext: (snapshot: ContextUsageSnapshot) => void;
  dispatch: (action: { readonly type: "view/setRetryStatus"; readonly status: null }) => void;
  transcriptBatch: { flushNow: () => void };
  resetRenderSurface: () => void;
  runSessionFinalizers: () => void;
  abortAllForkControllers: () => void;
  runningRef: MutableRef<boolean>;
  turnGuard: TurnGuard;
  skillAbortRef: MutableRef<AbortController | null>;
  currentAgentCallIdRef: MutableRef<string | null>;
  generatorActiveRef: MutableRef<boolean>;
  compactTerminalRef: MutableRef<boolean>;
  pasteStoreRef: MutableRef<PasteStore>;
}

export type ClearTranscriptFn = () => void;

export function createClearTranscript(deps: ClearTranscriptDeps): ClearTranscriptFn {
  const {
    session,
    broker,
    agent,
    sessionTitle,
    createPasteStore,
    setTranscript,
    setStreamingId,
    setStreamingText,
    setStreamingThinking,
    setStreamingCommittedLen,
    setBusy,
    setProgressStartedAt,
    setProgressInputTokens,
    setLiveOutputTokens,
    setMainLastContext,
    dispatch,
    transcriptBatch,
    resetRenderSurface,
    runSessionFinalizers,
    abortAllForkControllers,
    runningRef,
    turnGuard,
    skillAbortRef,
    currentAgentCallIdRef,
    generatorActiveRef,
    compactTerminalRef,
    pasteStoreRef,
  } = deps;

  function clearCurrentConversation(): void {
    // Clearing mid-turn cancels the live turn: abort() bumps the generation so
    // that turn's finally settles to a no-op (no output appended, no resume).
    if (runningRef.current) turnGuard.abort();
    agent.cancel();
    void cleanupConversationShells(session.id);
    stopBackgroundMcpCalls();
    abortAllForkControllers();
    skillAbortRef.current?.abort("user-cancel");
    skillAbortRef.current = null;
    currentAgentCallIdRef.current = null;
    runningRef.current = false;
    generatorActiveRef.current = false;
    compactTerminalRef.current = false;
    setBusy(false);
    setProgressStartedAt(null);
    setProgressInputTokens(0);
    setLiveOutputTokens(0);
    dispatch({ type: "view/setRetryStatus", status: null });
    setStreamingId(null);
    setStreamingText("");
    setStreamingThinking("");
    setStreamingCommittedLen(0);
    // The queue is left alone, so input still queued goes to the new conversation;
    // a queued clear runs only after the input ahead of it went out. Each entry
    // already holds its expanded text and images, so the paste store can go.
    pasteStoreRef.current.clear();
    resetRenderSurface();
    setTranscript([]);
    transcriptBatch.flushNow();
    session.messages.splice(0);
    session.records.splice(0);
    clearMainDiscoveredTools();
    session.systemInjections.splice(0);
    // The new transcript file cannot reference marks in the old one.
    session.preservedImageLedger = new Map();
    delete session.toolOutputArchive;
    cleanupSessionHeapState(session.id, session.storageCwd);
    invalidateGitStatus();
    retireSessionGoal(session.id);
    runSessionFinalizers();
  }

  return function clearTranscript(): void {
    const previousId = session.id;
    const nextId = randomUUID();
    const transfer = reserveClearedSession(session, nextId);
    try {
      clearCurrentConversation();
      session.id = nextId;
      rebindSessionSignIns(previousId, session);
    } finally {
      if (transfer) releaseSession(session.id === nextId ? previousId : nextId);
    }
    session.historyOrigin = "cleared";
    agent.rebindSessionIdentity();
    session.worktree = null;
    session.cwd = session.storageCwd;
    setTaskOutputSession({ sessionId: session.id, cwd: process.cwd() });
    initScratchpadDir(session.storageCwd, session.id);
    pasteStoreRef.current = createPasteStore(session.id);
    // Whoever holds an image (a paste, a media read, a generated picture, a
    // server's prompt) reaches the store through the registry, while the turn
    // expands placeholders against this ref. Swapping one without the other
    // leaves them naming different stores, and every reference minted after the
    // clear resolves to nothing — the image reads as literal text instead.
    setActivePasteStore(pasteStoreRef.current);
    session.chain.headUuid = null;
    sessionTitle.reset();
    const brokerNow = broker.read();
    session.pendingMeta = sessionMetaFromBrokerState(session, brokerNow, nowIso());
    holdTranscriptUntilFirstTurn(session);
    setMainLastContext({
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: estimateHarnessTokens(brokerNow.provider, brokerNow.model),
      cacheCreationInputTokens: 0,
    });
    clearLastUsage();
    agent.resetMicrocompactState();
    agent.resetSessionScopedPermissions();
  };
}

function reserveClearedSession(session: Session, nextId: string): boolean {
  const entry = liveSessionEntry(session.id);
  if (!entry || !isOwnEntry(entry) || entry.client === null) return false;
  const claim = claimSession({
    sessionId: nextId,
    cwd: session.storageCwd,
    client: entry.client,
    clientName: entry.clientName,
  });
  if (!claim.claimed) throw new SessionHeldError(nextId, claim.holder);
  return true;
}
