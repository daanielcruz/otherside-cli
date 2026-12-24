import { fstatSync, statSync, writeSync } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import type { Agent } from "@/engine/queue/index.ts";
import { discardMetaMessages } from "@/engine/queue/meta-messages.ts";
import { resetRecallStateForSession } from "@/engine/queue/runtime/prefetch.ts";
import { restoreGoalFromRecords } from "@/engine/queue/state.ts";
import { estimateHarnessTokens } from "@/engine/session/compact/harness-baseline.ts";
import { hydratePreservedImages } from "@/engine/session/compact/preserved-image-ledger.ts";
import { forgetDiscoveriesOfRemovedRecords } from "@/engine/session/discovered-tools-restore.ts";
import {
  latestContextUsageSnapshotFromSessionRecords,
  resolveSessionBrokerState,
  type Session,
  type SessionBrokerState,
  type SessionMetaRecord,
  type SessionRecord,
  sessionBrokerStateKey,
  sessionPathForCwd,
} from "@/engine/session/index.ts";
import { restoreSessionOpening } from "@/engine/session/opening/index.ts";
import { restoreReadStateFromRecords } from "@/engine/session/read-state-restore.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { replaySystemInjectionsFromRecords } from "@/engine/session/resume.ts";
import { rewriteSession, rewriteSessionInQueue } from "@/engine/session/rewrite.ts";
import {
  rewriteSystemInjectionLog,
  systemInjectionsBeforeCut,
} from "@/engine/session/system-injection-store.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { type ContextUsageSnapshot, mainContextSnapshot } from "@/engine/session/usage/snapshot.ts";
import { restoreToolOutputArchive } from "@/engine/tool-output-archive/index.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { fastModeForProvider, type UserConfig } from "@/kernel/config/config.ts";
import type { ImageMediaType } from "@/kernel/std/types/image.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import { parsePermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { BrokerHandle } from "@/kernel/std/types/request.ts";
import type { MutableRef } from "@/kernel/std/types/state.ts";
import { restoreFilesForRewind } from "@/kernel/storage/file-history.ts";
import {
  anchorFromIndex,
  enqueueWrite,
  invalidateOffsetIndex,
  KEPT_TAIL_MAX_BYTES,
} from "./infra.ts";
import {
  type AnchorLine,
  collectMetadataLines,
  findAnchorLine,
  readRange,
  spliceTailStreaming,
} from "./transcript/truncate.ts";

export type RewindMode = "conversation" | "code" | "both";

export interface RewindToTranscriptIdDeps {
  session: Session;
  broker: BrokerHandle;
  agent: Agent;
  queueActions: { clear: () => void };
  getRuntimeConfig: () => UserConfig;
  setTranscript: (
    value:
      | readonly TranscriptEntry[]
      | ((prev: readonly TranscriptEntry[]) => readonly TranscriptEntry[]),
  ) => void;
  setMainLastContext: (snapshot: ContextUsageSnapshot) => void;
  setPromptText: (text: string) => void;
  pasteStoreRef: MutableRef<PasteStore>;
  suppressBrokerPersistenceRef: MutableRef<boolean>;
  persistedSessionBrokerStateRef: MutableRef<string>;
  pendingBrokerMetaRef: MutableRef<SessionMetaRecord | null>;
  overlayStack: { closeTop: () => void };
  transcriptBatch: { flushNow: () => void };
  getTranscriptEntries: () => readonly TranscriptEntry[];
  resetRenderSurface: () => void;
  findRewindCutIndex: (
    records: SessionRecord[],
    selectedAnchor: string | undefined,
    userDroppedCount: number,
  ) => number;
  estimateTokens: (entries: readonly TranscriptEntry[], live: string) => number;
}

export type RewindToTranscriptIdFn = (id: string, mode?: RewindMode) => void;

export function createRewindToTranscriptId(deps: RewindToTranscriptIdDeps): RewindToTranscriptIdFn {
  const { session, overlayStack, getTranscriptEntries } = deps;

  return function rewindToTranscriptId(id: string, mode: RewindMode = "conversation"): void {
    const entries = getTranscriptEntries();
    const idx = entries.findIndex((entry) => entry.id === id);
    if (idx < 0) {
      overlayStack.closeTop();
      return;
    }
    const selected = entries[idx];
    if (!selected || selected.kind !== "user") {
      overlayStack.closeTop();
      return;
    }
    const droppedTurnIds = entries
      .slice(idx)
      .filter((entry) => entry.kind === "user")
      .map((entry) => entry.id);
    let skippedExternallyModified: string[] = [];
    if (mode === "code" || mode === "both") {
      ({ skippedExternallyModified } = restoreFilesForRewind(session.id, droppedTurnIds));
    }
    if (mode === "conversation" || mode === "both") {
      applyConversationRewind(deps, { id, mode, entries, idx, selected });
    } else {
      session.append("rewind", { id, mode, files: droppedTurnIds.length });
    }
    if (skippedExternallyModified.length > 0) {
      deps.setTranscript((prev) => [
        ...prev,
        {
          id: `rewind-skip-${Date.now().toString(36)}`,
          kind: "system",
          text: `restore code skipped ${skippedExternallyModified.length} file(s) modified by another session: ${skippedExternallyModified.join(", ")}`,
          isError: true,
        },
      ]);
    }
    overlayStack.closeTop();
  };
}

function applyConversationRewind(
  deps: RewindToTranscriptIdDeps,
  ctx: {
    id: string;
    mode: RewindMode;
    entries: readonly TranscriptEntry[];
    idx: number;
    selected: TranscriptEntry;
  },
): void {
  const {
    session,
    broker,
    agent,
    getRuntimeConfig,
    setTranscript,
    setMainLastContext,
    setPromptText,
    pasteStoreRef,
    suppressBrokerPersistenceRef,
    persistedSessionBrokerStateRef,
    pendingBrokerMetaRef,
    transcriptBatch,
    resetRenderSurface,
    findRewindCutIndex,
    estimateTokens,
  } = deps;
  const { id, mode, entries, idx, selected } = ctx;

  const kept = entries.slice(0, idx);
  const userDroppedCount = entries.slice(idx).filter((entry) => entry.kind === "user").length;
  const cutAt = findRewindCutIndex(session.records, selected.anchor, userDroppedCount);
  let restoredImages: { id: number; data: string; mediaType: string }[] = [];
  const cutRecord = session.records[cutAt];
  if (cutRecord && cutRecord.type === "user_message") {
    if (Array.isArray(cutRecord.pastedImages)) {
      restoredImages = cutRecord.pastedImages;
    }
  }
  const { keptRecords, historicBrokerState, injectionLogCut } = applyConversationRewindState(
    {
      session,
      broker,
      agent,
      runtimeConfig: getRuntimeConfig(),
      suppressRef: suppressBrokerPersistenceRef,
      persistedRef: persistedSessionBrokerStateRef,
    },
    { record: cutRecord, end: session.records.length },
  );
  pasteStoreRef.current.clear();
  const restoredPromptPrefix = restoreImagesToPromptPrefix(pasteStoreRef.current, restoredImages);
  const rewindAnchorUuid =
    cutRecord && cutRecord.type === "user_message" && typeof cutRecord.uuid === "string"
      ? cutRecord.uuid
      : null;
  let sessionFileSize = 0;
  try {
    sessionFileSize = statSync(sessionPathForCwd(session.storageCwd, session.id)).size;
  } catch {}
  pendingBrokerMetaRef.current = null;
  session.pendingMeta = null;
  const headBeforeRewind = session.chain.headUuid;
  void persistRewind(session, {
    anchorUuid: rewindAnchorUuid,
    preservedFromByte: sessionFileSize,
    injectionLogCut,
    onFailure: () => {
      if (session.chain.headUuid !== null) return;
      if (session.recordsArePartial) {
        session.chain.headUuid = headBeforeRewind;
        return;
      }
      void rewriteSession(session).catch(() => {});
      if (injectionLogCut) void rewriteSystemInjectionLog(session).catch(() => {});
    },
  });
  applyRewindContextUsage({
    keptRecords,
    target: historicBrokerState,
    broker,
    kept,
    estimateTokens,
    setMainLastContext,
  });
  resetRenderSurface();
  setTranscript(kept);
  transcriptBatch.flushNow();
  setPromptText(`${restoredPromptPrefix}${selected.text}`);
}

interface ConversationRewindDeps {
  session: Session;
  agent: Agent;
  broker: BrokerHandle;
  runtimeConfig: UserConfig;
  suppressRef?: MutableRef<boolean>;
  persistedRef?: MutableRef<string>;
}

function applyConversationRewindState(
  deps: ConversationRewindDeps,
  cut: { record: SessionRecord | undefined; end: number },
) {
  const { session, agent, broker, runtimeConfig } = deps;
  const cutRecord = cut.record;
  const cutAt = cutRecord ? session.records.indexOf(cutRecord) : session.records.length;
  const permissionMode =
    cutRecord?.type === "user_message" ? parsePermissionMode(cutRecord.permissionMode) : undefined;
  const injections = systemInjectionsBeforeCut(
    session.systemInjections,
    session.records.slice(0, cut.end),
    cutAt,
  );
  const injectionLogCut = injections.length !== session.systemInjections.length;
  session.systemInjections.splice(0, session.systemInjections.length, ...injections);
  // Only the selected history belongs to the cut; later appends retain their ownership.
  const removedRecords = session.records.splice(cutAt, cut.end - cutAt);
  forgetDiscoveriesOfRemovedRecords(removedRecords, session.records);
  restoreSessionOpening(session.id, session.records);
  restoreReadStateFromRecords(session.records);
  const keptRecords = [...session.records];
  if (permissionMode && broker.read().permissionMode !== permissionMode)
    broker.dispatch({ kind: "set_permission_mode", mode: permissionMode });
  const historicBrokerState = resolveSessionBrokerState(keptRecords, broker.read());
  restoreBrokerStateOnRewind({
    broker,
    target: historicBrokerState,
    runtimeConfig,
    suppressRef: deps.suppressRef ?? { current: false },
    persistedRef: deps.persistedRef ?? { current: "" },
  });
  agent.resetMicrocompactState();
  agent.resetSessionScopedPermissions();
  discardMetaMessages(session.id);
  replaySystemInjectionsFromRecords(session.records, agent, session.systemInjections);
  restoreGoalFromRecords(session.id, keptRecords);
  resetRecallStateForSession(session.id);
  const rebuilt = sanitizeMessages(sessionRecordsToMessages(session.records), {
    preserveToolReferences: true,
    preservePromptSubmitContext: true,
  });
  session.messages.splice(0, session.messages.length, ...rebuilt);
  session.toolOutputArchive = restoreToolOutputArchive(
    session.messages,
    session.records.flatMap((record) =>
      record.type === "content_replacement"
        ? [{ kind: record.kind, toolUseId: record.toolUseId, replacement: record.replacement }]
        : [],
    ),
  );
  session.pendingMeta = null;
  return { keptRecords, historicBrokerState, injectionLogCut };
}

export async function rewindConversation(
  deps: ConversationRewindDeps,
  anchorUuid: string,
): Promise<RewindOutcome> {
  const { session } = deps;
  if (session.recordsArePartial)
    return {
      committed: false,
      reason:
        "The reduced session view cannot be rewound safely. Load the full conversation first.",
    };
  const cutAt = session.records.findIndex(
    (record) =>
      record.type === "user_message" &&
      record.uuid === anchorUuid &&
      !record.isSidechain &&
      !record.isMeta &&
      !record.modelOnly,
  );
  if (cutAt < 0)
    return { committed: false, reason: "The user message is not available in this conversation." };
  const cut = { record: session.records[cutAt], end: session.records.length };
  const path = sessionPathForCwd(session.storageCwd, session.id);
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return rewindRefused();
  }
  return persistRewind(session, {
    anchorUuid,
    preservedFromByte: size,
    injectionLogCut: false,
    commit: () => {
      const { injectionLogCut } = applyConversationRewindState(deps, cut);
      return { injectionLogCut, reparentedTail: session.records.length > cutAt };
    },
  });
}

export function restoreBrokerStateOnRewind(args: {
  broker: BrokerHandle;
  target: SessionBrokerState;
  runtimeConfig: UserConfig;
  suppressRef: MutableRef<boolean>;
  persistedRef: MutableRef<string>;
}): void {
  const { broker, target, runtimeConfig, suppressRef, persistedRef } = args;
  suppressRef.current = true;
  try {
    const current = broker.read();
    const sameRoute = current.provider === target.provider && current.model === target.model;
    if (sameRoute) {
      if (current.effort !== target.effort) {
        broker.dispatch({ kind: "set_effort", effort: target.effort });
      }
      const historicFastMode =
        target.fastMode ?? fastModeForProvider(runtimeConfig, target.provider);
      if (broker.read().fastMode !== historicFastMode) {
        broker.dispatch({ kind: "set_fast_mode", enabled: historicFastMode });
      }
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
    }
    const historicMultiProvider = target.multiProvider ?? runtimeConfig.multiProvider === true;
    if (broker.read().multiProvider !== historicMultiProvider) {
      broker.dispatch({ kind: "set_multi_provider", enabled: historicMultiProvider });
    }
  } finally {
    suppressRef.current = false;
    persistedRef.current = sessionBrokerStateKey({
      ...broker.read(),
      provider: target.provider,
      model: target.model,
    });
  }
}

function applyRewindContextUsage(args: {
  keptRecords: SessionRecord[];
  target: SessionBrokerState;
  broker: BrokerHandle;
  kept: readonly TranscriptEntry[];
  estimateTokens: (entries: readonly TranscriptEntry[], live: string) => number;
  setMainLastContext: (snapshot: ContextUsageSnapshot) => void;
}): void {
  const { keptRecords, broker, kept, estimateTokens, setMainLastContext } = args;
  const rewindBroker = broker.read();
  const rewindContextUsage = latestContextUsageSnapshotFromSessionRecords(keptRecords, {
    provider: rewindBroker.provider,
    model: rewindBroker.model,
  });
  if (rewindContextUsage) {
    setMainLastContext(mainContextSnapshot(rewindContextUsage, rewindBroker));
    return;
  }
  setMainLastContext({
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens:
      estimateTokens(kept, "") + estimateHarnessTokens(rewindBroker.provider, rewindBroker.model),
    cacheCreationInputTokens: 0,
  });
}

export function restoreImagesToPromptPrefix(
  pasteStore: PasteStore,
  images: { id: number; data: string; mediaType: string }[],
): string {
  let prefix = "";
  for (const img of images) {
    const { placeholder } = pasteStore.add({
      type: "image",
      content: img.data,
      mediaType: img.mediaType as ImageMediaType,
    });
    prefix += `${placeholder} `;
  }
  return prefix;
}

export interface RewindTruncateRequest {
  anchorUuid: string;
  preservedFromByte: number;
}

interface RewindPersistRequest {
  anchorUuid: string | null;
  preservedFromByte: number;
  /** The injection log lost events with the cut, so its stored copy follows the transcript. */
  injectionLogCut: boolean;
  onFailure?: () => void;
  commit?: () => { injectionLogCut: boolean; reparentedTail: boolean };
}

export type RewindOutcome =
  | { committed: true; injectionLogCut: boolean; warnings: string[] }
  | { committed: false; reason: string };

/**
 * Drops the rewound turns from the transcript. The chain head is settled inside the
 * same write queue every later append waits on, so nothing appended after the rewind
 * can ever be written without a parent. When the file cannot drop the turns — a
 * reduced large-resume view refuses a rewrite — the head stays on the chain the file
 * holds: the turns come back on resume instead of the history before them vanishing.
 * The injection log is cut only where the turns are, so the turns a reduced view
 * brings back on resume keep their injections.
 */
export function persistRewind(s: Session, request: RewindPersistRequest): Promise<RewindOutcome> {
  const path = sessionPathForCwd(s.storageCwd, s.id);
  return enqueueWrite(path, async () => {
    if (request.commit && s.recordsArePartial)
      return {
        committed: false,
        reason:
          "The reduced session view cannot be rewound safely. Load the full conversation first.",
      };
    const head = s.chain.headUuid;
    const refuse = (): RewindOutcome => {
      if (request.onFailure) request.onFailure();
      else s.chain.headUuid = head;
      return rewindRefused();
    };
    s.chain.headUuid = null;
    if (request.anchorUuid === null) return refuse();
    let failure: RewindTruncateError | undefined;
    try {
      if (
        !(await truncateInQueue(s, path, {
          anchorUuid: request.anchorUuid,
          preservedFromByte: request.preservedFromByte,
        }))
      )
        return refuse();
    } catch (error) {
      if (!request.commit || !(error instanceof RewindTruncateError) || !error.changed)
        return refuse();
      failure = error;
      s.chain.headUuid = error.anchor?.parentUuid ?? null;
    }
    const state = request.commit?.();
    const warnings: string[] = [];
    if (failure || state?.reparentedTail) {
      try {
        await rewriteSessionInQueue(s, failure?.metadataLines ?? []);
      } catch {
        warnings.push("Conversation rewound, but its transcript repair could not be completed.");
        if (failure) await terminateRewoundTail(path, warnings);
      }
      if (failure) warnings.push("Conversation rewound after a transcript maintenance failure.");
    }
    try {
      s.preservedImageLedger = hydratePreservedImages([s.records]);
    } catch {
      s.preservedImageLedger = new Map();
      warnings.push("Conversation rewound; its image ledger will be rebuilt.");
    }
    if (state?.injectionLogCut || request.injectionLogCut) {
      try {
        await rewriteSystemInjectionLog(s);
      } catch {
        warnings.push("Conversation rewound, but its pending-injection log could not be updated.");
        return { committed: true, injectionLogCut: false, warnings };
      }
    }
    return { committed: true, injectionLogCut: true, warnings };
  });
}

function rewindRefused(): RewindOutcome {
  return {
    committed: false,
    reason: "The conversation could not be rewound. Its history was not changed.",
  };
}

export function truncateRewoundTail(
  s: Session,
  request: RewindTruncateRequest & { onFailure?: () => void },
): Promise<boolean> {
  const path = sessionPathForCwd(s.storageCwd, s.id);
  return enqueueWrite(path, async () => {
    const truncated = await truncateInQueue(s, path, request);
    if (!truncated) request.onFailure?.();
    return truncated;
  });
}

export class RewindTruncateError extends Error {
  readonly changed: boolean;
  readonly anchor: AnchorLine | null;
  readonly metadataLines: string[];

  constructor(
    cause: unknown,
    state: { changed: boolean; anchor: AnchorLine | null; metadataLines: string[] },
  ) {
    super(cause instanceof Error ? cause.message : "Transcript truncation failed", { cause });
    this.name = "RewindTruncateError";
    this.changed = state.changed;
    this.anchor = state.anchor;
    this.metadataLines = state.metadataLines;
  }
}

async function terminateRewoundTail(path: string, warnings: string[]): Promise<void> {
  let handle: FileHandle | undefined;
  try {
    handle = await open(path, "r+");
    const { size } = await handle.stat();
    if (size === 0) return;
    const last = await readRange(handle, { start: size - 1, end: size });
    // Even an unsuccessful repair must leave the next append on a separate JSONL line.
    if (last[0] !== 0x0a) writeSync(handle.fd, "\n", size, "utf8");
  } catch {
    warnings.push("Conversation rewound; the transcript tail could not be terminated safely.");
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function truncateInQueue(
  s: Session,
  path: string,
  request: RewindTruncateRequest,
): Promise<boolean> {
  let handle: FileHandle;
  try {
    handle = await open(path, "r+");
  } catch {
    return false;
  }
  let anchor: AnchorLine | null = null;
  let originalSize = 0;
  let changed = false;
  let metadataLines: string[] = [];
  let failure: RewindTruncateError | undefined;
  try {
    const { size } = await handle.stat();
    originalSize = size;
    if (request.preservedFromByte > size) return false;
    anchor =
      (await anchorFromIndex(handle, {
        path,
        anchorUuid: request.anchorUuid,
        fileSize: size,
      })) ?? (await findAnchorLine(handle, { fileSize: size, anchorUuid: request.anchorUuid }));
    if (anchor === null) return false;
    if (anchor.lineStart >= request.preservedFromByte) return false;
    invalidateOffsetIndex(path);
    metadataLines = await collectMetadataLines(handle, {
      start: Math.min(anchor.lineEnd + 1, request.preservedFromByte),
      end: request.preservedFromByte,
    });
    const metadataBlock = Buffer.from(metadataLines.map((line) => `${line}\n`).join(""), "utf8");
    if (size > request.preservedFromByte)
      metadataLines = [
        ...metadataLines,
        ...(await collectMetadataLines(handle, { start: request.preservedFromByte, end: size })),
      ];
    if (size - request.preservedFromByte > KEPT_TAIL_MAX_BYTES) {
      await spliceTailStreaming(handle, {
        path,
        truncateAt: anchor.lineStart,
        head: metadataBlock,
        tailStart: request.preservedFromByte,
        fileSize: size,
      });
    } else {
      const appended = await readRange(handle, { start: request.preservedFromByte, end: size });
      const kept = Buffer.concat([metadataBlock, appended]);
      await handle.truncate(anchor.lineStart);
      changed = true;
      if (kept.length > 0) await handle.write(kept, 0, kept.length, anchor.lineStart);
    }
    changed = true;
  } catch (error) {
    if (!changed && anchor !== null) {
      // A truncate can change the file and still reject; failure inspection cannot replace its cause.
      try {
        changed = fstatSync(handle.fd).size < originalSize;
      } catch {
        try {
          changed = statSync(path).size < originalSize;
        } catch {}
      }
    }
    failure = new RewindTruncateError(error, { changed, anchor, metadataLines });
  } finally {
    try {
      await handle.close();
    } catch (error) {
      failure ??= new RewindTruncateError(error, { changed, anchor, metadataLines });
    }
  }
  if (failure) throw failure;
  if (changed && anchor !== null) {
    invalidateOffsetIndex(path);
    if (s.chain.headUuid === null) s.chain.headUuid = anchor.parentUuid;
    try {
      s.preservedImageLedger = hydratePreservedImages([s.records]);
    } catch (error) {
      throw new RewindTruncateError(error, { changed, anchor, metadataLines });
    }
  }
  return changed;
}
