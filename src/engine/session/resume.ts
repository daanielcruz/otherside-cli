import { rebindSessionSignIns, releaseRemovedSignIns } from "@/engine/accounts/session-sign-in.ts";
import { restoreSessionTasks } from "@/engine/background/cron/restore.ts";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import {
  type ContinuedSession,
  continueImportedSession,
  isImportedSession,
} from "@/engine/import/continue.ts";
import { stopBackgroundMcpCalls } from "@/engine/mcp/auto-background.ts";
import type { Agent } from "@/engine/queue/index.ts";
import { resumeSessionGoal } from "@/engine/queue/runtime/goal-after-turn.ts";
import { estimateHarnessTokens } from "@/engine/session/compact/harness-baseline.ts";
import { setEstimatedUsage, setLastUsage } from "@/engine/session/compact/last-usage.ts";
import {
  hydratePreservedImages,
  type PreservedImageLedger,
} from "@/engine/session/compact/preserved-image-ledger.ts";
import { estimateConversationTokens } from "@/engine/session/compact/token-count.ts";
import { restoreDiscoveredToolsFromRecords } from "@/engine/session/discovered-tools-restore.ts";
import { cleanupSessionHeapState } from "@/engine/session/finalize.ts";
import {
  latestContextUsageSnapshotFromSessionRecords,
  loadSessionForResume,
  resolveSessionBrokerState,
  type Session,
  type SessionBrokerState,
  type SessionRecord,
  seedResumedSessionTitle,
  sessionBrokerStateKey,
  type UsageRecord,
} from "@/engine/session/index.ts";
import { forgetLastClientMark } from "@/engine/session/last-client.ts";
import { restoreSessionOpening } from "@/engine/session/opening/index.ts";
import { restoreReadStateFromRecords } from "@/engine/session/read-state-restore.ts";
import { isMessageRecord, lastCompactionBoundaryIndex } from "@/engine/session/record/index.ts";
import type { ToolOutputArchiveSessionRecord } from "@/engine/session/record/schema.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import {
  claimSession,
  releaseSession,
  type SessionRegistryEntry,
  sessionHolderLabel,
} from "@/engine/session/registry.ts";
import { saveSessionSignIns } from "@/engine/session/released-sign-ins.ts";
import {
  loadSystemInjectionsForSession,
  pendingSystemInjections,
  type SystemInjectionEvent,
} from "@/engine/session/system-injection-store.ts";
import { quoteTitleForResume } from "@/engine/session/title/resolve.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import type { TokenTotals, UsageByProvider } from "@/engine/session/usage/provider.ts";
import { type ContextUsageSnapshot, mainContextSnapshot } from "@/engine/session/usage/snapshot.ts";
import {
  mainTokenTotalsFromRecords,
  usageByProviderFromRecords,
} from "@/engine/session/usage/store.ts";
import {
  attachSessionWorktreeHost,
  detachSessionWorktreeHost,
  readProjectWorktreeSlot,
  restoreSessionWorktreeOnResume,
  stampedWorktreeStateFrom,
} from "@/engine/session/worktree.ts";
import { restoreToolOutputArchive } from "@/engine/tool-output-archive/index.ts";
import { cleanupConversationShells } from "@/engine/tools/builtins/background.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { fastModeForProvider, type UserConfig } from "@/kernel/config/config.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";
import { dim } from "@/terminal-runtime";

export interface SessionTitleSink {
  setTitle(title: string | null): void;
  setAttempted(attempted: boolean): void;
  reset(): void;
}

export interface ResumeSessionDeps {
  session: Session;
  broker: BrokerHandle;
  agent: Agent;
  sessionTitle: SessionTitleSink;
  createPasteStore: (sessionId: string) => PasteStore;
  recordsToTranscript: (records: SessionRecord[]) => TranscriptEntry[];
  getRuntimeConfig: () => UserConfig;
  setTranscript: (
    value:
      | readonly TranscriptEntry[]
      | ((prev: readonly TranscriptEntry[]) => readonly TranscriptEntry[]),
  ) => void;
  setMainLastContext: (snapshot: ContextUsageSnapshot) => void;
  setUsageByProvider: (usage: UsageByProvider) => void;
  setMainTokenTotals: (totals: TokenTotals) => void;
  pasteStoreRef: MutableRef<PasteStore>;
  suppressBrokerPersistenceRef: MutableRef<boolean>;
  persistedSessionBrokerStateRef: MutableRef<string>;
  nextTranscriptId: (prefix: string) => string;
  transcriptBatch: { flushNow: () => void };
  runSessionFinalizers: () => void;
  resetRenderSurface: () => void;
}

export type ResumeSessionFn = (id: string) => Promise<void>;

const CONTINUED_COPY_NOTICE =
  "Continuing an imported session in a copy; the import stays as it was. The first request carries no cached context, and reasoning from the import is shown, never sent.";

export function createResumeSession(deps: ResumeSessionDeps): ResumeSessionFn {
  const {
    session,
    broker,
    agent,
    sessionTitle,
    createPasteStore,
    recordsToTranscript,
    getRuntimeConfig,
    setTranscript,
    setMainLastContext,
    setUsageByProvider,
    setMainTokenTotals,
    pasteStoreRef,
    suppressBrokerPersistenceRef,
    persistedSessionBrokerStateRef,
    nextTranscriptId,
    transcriptBatch,
    runSessionFinalizers,
    resetRenderSurface,
  } = deps;

  return async function resumeSession(requestedId: string): Promise<void> {
    const continued = isImportedSession(requestedId)
      ? await continueImportedSession(requestedId)
      : null;
    const id = continued?.sessionId ?? requestedId;
    const previousSessionId = session.id;
    if (id === previousSessionId) {
      await switchSession(id, continued);
      return;
    }
    const claim = claimSession({
      sessionId: id,
      cwd: process.cwd(),
      client: "terminal",
      clientName: null,
    });
    if (!claim.claimed) throw new SessionHeldError(id, claim.holder);
    try {
      await switchSession(id, continued);
    } finally {
      // The identity can already be live when a later metadata write fails.
      const released = session.id === id ? previousSessionId : id;
      forgetLastClientMark(released);
      releaseSession(released);
    }
  };

  async function switchSession(id: string, continued: ContinuedSession | null): Promise<void> {
    const {
      records,
      modelRecords,
      usageRecords,
      chainHead,
      cwd,
      tailRecords,
      preservedImageLedger,
    } = await loadSessionForResume(id);
    const resumedCwd = cwd ?? session.storageCwd;
    const systemInjections = loadSystemInjectionsForSession(id, resumedCwd);
    if (records.length === 0) {
      setTranscript((t) => [
        ...t,
        {
          id: nextTranscriptId("sys"),
          kind: "system",
          text: `session ${id} is empty`,
        },
      ]);
      return;
    }
    // Large resumes materialize typed transcript entries only for the loaded tail.
    const entries = recordsToTranscript(tailRecords);
    // Restore the latest unmet durable goal marker before the resumed session
    // becomes visible so its stop gate and status badge are active immediately.
    resumeSessionGoal({ from: session.id, to: id, records });
    const restoredUsage = usageByProviderFromRecords([...records, ...usageRecords]);
    const restoredBrokerState = resolveSessionBrokerState(records, broker.read());
    const restoredContextUsage = latestContextUsageSnapshotFromSessionRecords(
      records,
      {
        provider: restoredBrokerState.provider,
        model: restoredBrokerState.model,
      },
      usageRecords,
    );
    // Shared messages derivation for context baseline + hydrate (single sanitize).
    const resumedMessages = sanitizeMessages(sessionRecordsToMessages(modelRecords), {
      preserveToolReferences: true,
      preservePromptSubmitContext: true,
    });
    applyResumedContextUsage({
      restoredContextUsage,
      target: restoredBrokerState,
      // Baseline the resumed context on the COMPACTED message set (what actually
      // goes to the model), not the full display transcript — which keeps the
      // pre-compaction history the record still holds. Resuming a just-compacted
      // session otherwise reads ~full context ("0% available"). Matches the fresh
      // startup path (`estimateConversationTokens(session.messages)`).
      messagesBaseline: estimateConversationTokens(resumedMessages),
      setMainLastContext,
    });
    const previousSessionId = session.id;
    await cleanupConversationShells(previousSessionId);
    stopBackgroundMcpCalls();
    cleanupSessionHeapState(session.id, session.storageCwd);
    runSessionFinalizers();
    detachSessionWorktreeHost(previousSessionId);
    const releasedSignIns = hydrateSessionFromRecords({
      session,
      id,
      records,
      modelRecords,
      usageRecords,
      chainHead,
      systemInjections,
      pasteStoreRef,
      createPasteStore,
      messages: resumedMessages,
      preservedImageLedger,
    });
    agent.resetSessionScopedPermissions();
    agent.rebindSessionIdentity();
    session.storageCwd = resumedCwd;
    session.worktree = null;
    session.cwd = resumedCwd;
    setTrackedCwd(resumedCwd);
    attachSessionWorktreeHost(session);
    // The transcript stamp is the restore source of truth; the project slot
    // only covers transcripts that predate stamps.
    const stamped = stampedWorktreeStateFrom(records);
    const recordedWorktree = stamped.stamped ? stamped.state : readProjectWorktreeSlot(id);
    const worktreeRestore = await restoreSessionWorktreeOnResume(session, recordedWorktree);
    setTrackedCwd(session.cwd);
    setTaskOutputSession({ sessionId: id, cwd: session.cwd });
    restoreBrokerStateOnResume({
      broker,
      target: restoredBrokerState,
      runtimeConfig: getRuntimeConfig(),
      suppressRef: suppressBrokerPersistenceRef,
      persistedRef: persistedSessionBrokerStateRef,
    });
    seedResumedSessionTitle(sessionTitle, id, () => session.id === id);
    session.append("resume", { id, records: records.length });
    replaySystemInjectionsFromRecords(session.records, agent, session.systemInjections);
    resetRenderSurface();
    const notices = [
      ...(continued !== null ? [CONTINUED_COPY_NOTICE] : []),
      ...(worktreeRestore.warning !== undefined ? [worktreeRestore.warning] : []),
    ];
    const resumeEntries = [
      ...entries,
      ...notices.map((text) => ({ id: nextTranscriptId("sys"), kind: "system" as const, text })),
    ];
    setTranscript(resumeEntries);
    transcriptBatch.flushNow();
    setUsageByProvider(restoredUsage);
    setMainTokenTotals(mainTokenTotalsFromRecords([...records, ...usageRecords]));
    if (!releasedSignIns) return;
    try {
      await saveSessionSignIns(session, broker);
    } catch (cause) {
      throw new Error(
        `Session resumed, but its sign-ins could not be saved: ${errorMessage(cause)}`,
        {
          cause,
        },
      );
    }
  }
}

function applyResumedContextUsage(args: {
  restoredContextUsage: ContextUsageSnapshot | null;
  target: SessionBrokerState;
  messagesBaseline: number;
  setMainLastContext: (snapshot: ContextUsageSnapshot) => void;
}): void {
  const { restoredContextUsage, target, messagesBaseline, setMainLastContext } = args;
  if (restoredContextUsage) {
    setMainLastContext(mainContextSnapshot(restoredContextUsage, target));
    setLastUsage(restoredContextUsage);
    return;
  }
  const resumeBaseline = messagesBaseline + estimateHarnessTokens(target.provider, target.model);
  setMainLastContext({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: resumeBaseline,
    cacheCreationInputTokens: 0,
  });
  setEstimatedUsage({
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheReadInputTokens: resumeBaseline,
  });
}

function restoreBrokerStateOnResume(args: {
  broker: BrokerHandle;
  target: SessionBrokerState;
  runtimeConfig: UserConfig;
  suppressRef: MutableRef<boolean>;
  persistedRef: MutableRef<string>;
}): void {
  const { broker, target, runtimeConfig, suppressRef, persistedRef } = args;
  suppressRef.current = true;
  try {
    if (broker.read().provider !== target.provider) {
      broker.dispatch({
        kind: "set_route",
        route: { provider: target.provider, model: target.model },
        source: "resume",
        requestedModel: target.model,
        fastMode: target.fastMode ?? fastModeForProvider(runtimeConfig, target.provider),
      });
    } else if (broker.read().model !== target.model) {
      broker.dispatch({
        kind: "set_route",
        route: { provider: target.provider, model: target.model },
        source: "resume",
        requestedModel: target.model,
        fastMode: target.fastMode ?? fastModeForProvider(runtimeConfig, target.provider),
      });
    }
    if (broker.read().effort !== target.effort) {
      broker.dispatch({ kind: "set_effort", effort: target.effort });
    }
    const restoredFastMode = target.fastMode ?? fastModeForProvider(runtimeConfig, target.provider);
    if (broker.read().fastMode !== restoredFastMode) {
      broker.dispatch({ kind: "set_fast_mode", enabled: restoredFastMode });
    }
    if (target.permissionMode && broker.read().permissionMode !== target.permissionMode) {
      broker.dispatch({ kind: "set_permission_mode", mode: target.permissionMode });
    }
    // Ultracode is session-scoped, restored like effort: the resumed session's own
    // recorded state wins; a pre-persistence session (no recorded ultracode) falls
    // back to the runtime config default. Enabling re-applies the persisted effort.
    // Disabling clears a possibly-leaked ultracode from the PRE-resume broker via
    // `set_effort` (which clears ultracode + re-applies the same effort) — plain
    // `set_ultracode:false` would reset effort to the model default.
    const desiredUltracode =
      target.ultracode !== undefined ? target.ultracode : !!runtimeConfig.ultracode;
    if (desiredUltracode) {
      broker.dispatch({
        kind: "set_ultracode",
        enabled: true,
        effort:
          target.ultracode !== undefined
            ? (target.effort ?? "high")
            : (runtimeConfig.ultracodeEffort ?? "high"),
      });
    } else if (broker.read().ultracode) {
      broker.dispatch({ kind: "set_effort", effort: target.effort });
    }
  } finally {
    suppressRef.current = false;
    persistedRef.current = sessionBrokerStateKey(broker.read());
  }
}

/** Returns whether a removed sign-in needs to be recorded once the broker is restored. */
export function hydrateSessionFromRecords(args: {
  session: Session;
  id: string;
  records: SessionRecord[];
  modelRecords?: SessionRecord[];
  usageRecords: UsageRecord[];
  chainHead: string | null;
  systemInjections?: SystemInjectionEvent[];
  pasteStoreRef: MutableRef<PasteStore>;
  createPasteStore: (sessionId: string) => PasteStore;
  /** Precomputed model messages; when omitted, derived from modelRecords once. */
  messages?: ReturnType<typeof sanitizeMessages>;
  /** Ledger from the load pass; when omitted, the records are hydrated here. */
  preservedImageLedger?: PreservedImageLedger | undefined;
}): boolean {
  const {
    session,
    id,
    records,
    modelRecords = records,
    usageRecords,
    chainHead,
    systemInjections = loadSystemInjectionsForSession(id, session.storageCwd),
    pasteStoreRef,
    createPasteStore,
    messages,
    preservedImageLedger,
  } = args;
  const previousId = session.id;
  session.id = id;
  session.restoreSignIns(records.findLast((record) => record.type === "session_meta"));
  rebindSessionSignIns(previousId, session);
  const releasedSignIns = releaseRemovedSignIns(session);
  session.historyOrigin = "cold_resume";
  session.heldLines = null;
  session.preservedImageLedger =
    preservedImageLedger ?? hydratePreservedImages([records, modelRecords]);
  pasteStoreRef.current = createPasteStore(session.id);
  // Keep the prompt's paste placeholders backed by the resumed session's store.
  setActivePasteStore(pasteStoreRef.current);
  if (chainHead) session.chain.seed(chainHead);
  else session.chain.headUuid = null;
  session.records.splice(0, session.records.length, ...records);
  session.usageRecords.splice(0, session.usageRecords.length, ...usageRecords);
  session.systemInjections.splice(0, session.systemInjections.length, ...systemInjections);
  session.hookEvents.splice(0, session.hookEvents.length);
  const hydratedMessages =
    messages ??
    sanitizeMessages(sessionRecordsToMessages(modelRecords), {
      preserveToolReferences: true,
      preservePromptSubmitContext: true,
    });
  session.messages.splice(0, session.messages.length, ...hydratedMessages);
  restoreSessionOpening(session.id, records);
  restoreReadStateFromRecords(modelRecords);
  restoreDiscoveredToolsFromRecords(modelRecords);
  restoreSessionTasks(modelRecords);
  const archiveRecords = records
    .filter(
      (record): record is ToolOutputArchiveSessionRecord => record.type === "content_replacement",
    )
    .map((record) => ({
      kind: record.kind,
      toolUseId: record.toolUseId,
      replacement: record.replacement,
    }));
  session.toolOutputArchive = restoreToolOutputArchive(session.messages, archiveRecords);
  session.pendingMeta = null;
  return releasedSignIns;
}

/**
 * Rebuilds the system injections a resumed or rewound conversation still owes the
 * model, from its records and its side-store log. Input the user queued is never put
 * back: a session that closed with input still queued leaves that input unsent.
 */
export function replaySystemInjectionsFromRecords(
  records: readonly SessionRecord[],
  agent: Agent,
  systemInjections: readonly SystemInjectionEvent[],
): void {
  agent.discardInjections();
  for (let i = lastCompactionBoundaryIndex(records) + 1; i < records.length; i += 1) {
    const rec = records[i];
    if (rec?.type !== "injection_queued") continue;
    if (rec.source === "user") continue;
    agent.pushInjectionInMemoryOnly(rec.text);
  }
  for (const text of pendingSystemInjections(systemInjections, records)) {
    agent.restorePersistedInjection(text);
  }
}

export function hasMessageRecords(session: Session): boolean {
  return session.records.some(isMessageRecord);
}

/** A resume refused because another running process holds the session. */
export class SessionHeldError extends Error {
  constructor(
    readonly sessionId: string,
    readonly holder: SessionRegistryEntry,
  ) {
    super(`Session ${sessionId} is open in ${sessionHolderLabel(holder)}.`);
  }
}

/** Why a resume stopped: another running process holds the session, and how to go on anyway. */
export function heldSessionText(sessionId: string, holder: SessionRegistryEntry): string {
  return `Session ${sessionId} is open in ${sessionHolderLabel(holder)}.\nTo continue it in a copy: otherside --resume ${sessionId} --fork-session`;
}

/**
 * How to come back to this session. A session the user named is resumed by that name,
 * which is what they will recognise; the id carries sessions they never renamed. Only a
 * user-assigned title is offered, because that is the only one resume looks up — a
 * generated one would print a command that finds nothing.
 */
export function resumeExitText(
  sessionId: string,
  command = "otherside",
  worktreeName?: string | null,
  customTitle?: string | null,
): string {
  const worktreeFlag = worktreeName ? `--worktree ${worktreeName} ` : "";
  const target = customTitle ? quoteTitleForResume(customTitle) : sessionId;
  return `\n${dim("Resume this session with:")}\n${dim(`${command} ${worktreeFlag}--resume ${target}`)}\n`;
}
