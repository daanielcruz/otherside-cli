import { findModel } from "@/engine/model/catalog.ts";
import * as providers from "@/engine/providers/registry.ts";
import { ensureSessionOpening } from "@/engine/queue/runtime/opening.ts";
import {
  modelAutoCompactTrigger,
  providerCompactOutputLimit,
} from "@/engine/session/compact/index.ts";
import { clearLastUsage } from "@/engine/session/compact/last-usage.ts";
import {
  buildPostCompactRehydration,
  collectImageBlocks,
  POST_COMPACT_MAX_IMAGES,
  type RestoredFile,
} from "@/engine/session/compact/rehydration.ts";
import { summarizeConversation } from "@/engine/session/compact/summary.ts";
import { estimateTokens } from "@/engine/session/compact/token-count.ts";
import { pruneToolOutputArchiveForSession } from "@/engine/session/compact/tool-output-archive-prune.ts";
import { appendRecord, nowIso, sessionPathForCwd } from "@/engine/session/index.ts";
import { MAIN_SCOPE, readSetClearExcept } from "@/engine/tools/builtins/read/state.ts";
import { activeDeferredToolNames } from "@/engine/tools/deferred.ts";
import { assembleProviderTurn } from "@/engine/translator/index.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import {
  compactSummaryUserMessage,
  renderCompactSummary,
  summarizesVoiceCallTalk,
} from "@/harness/routines/compact/index.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { AsyncStream } from "@/kernel/std/stream/async.ts";
import type { AgentEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  afterCompactionBoundary,
  type CompactOrchestrationDeps,
  resolveCompactWindow,
} from "./support.ts";

export interface ForceCompactOptions {
  customInstructions?: string;
  onEvent?: (ev: ProviderEvent) => void;
  onCompactStart?: (info: { preTokens: number }) => void;
  onCompactDone?: (info: {
    mode: "summary" | "failed";
    durationMs: number;
    truncatedMessages: number;
    preTokens: number;
    summary?: string;
    error?: string;
    // True only for a genuine abort (the compact's own controller was aborted,
    // e.g. user Esc). Absent for other onCompactDone call sites that never
    // abort a controller, so downstream text falls back to message sniffing.
    cancelled?: boolean;
    restoredFiles?: RestoredFile[];
  }) => void;
}

export interface ForceCompactResult {
  dropped: number;
  truncated: number;
  summary: string;
  durationMs: number;
}

type CompactSummary = Awaited<ReturnType<typeof summarizeConversation>>;

interface CompactRun {
  ctx: RequestContext;
  controller: AbortController;
  start: number;
  preTokens: number;
  transcriptPath: string;
  before: number;
}

export async function forceCompact(
  deps: CompactOrchestrationDeps,
  opts?: ForceCompactOptions,
): Promise<ForceCompactResult> {
  const before = deps.agentDeps.session.messages.length;
  if (before === 0) return { dropped: 0, truncated: 0, summary: "", durationMs: 0 };
  const run = beginCompact(deps, opts, before);
  await fireConfiguredHooks(deps.agentDeps.config, "preCompact", {
    kind: "preCompact",
    ctx: {
      sessionId: deps.agentDeps.session.id,
      transcriptPath: run.transcriptPath,
      trigger: "manual",
      ...(opts?.customInstructions ? { customInstructions: opts.customInstructions } : {}),
    },
  });
  const result = await summarizeForCompact(deps, run, opts);
  return applyCompactSummary(deps, run, result, opts);
}

function beginCompact(
  deps: CompactOrchestrationDeps,
  opts: ForceCompactOptions | undefined,
  before: number,
): CompactRun {
  const ctx = deps.makeCtx();
  const controller = new AbortController();
  ctx.abortSignal = controller.signal;
  deps.setActiveAbortController(controller);
  const start = Date.now();
  const preTokens = estimateTokens(deps.agentDeps.session.messages);
  opts?.onCompactStart?.({ preTokens });
  const transcriptPath = sessionPathForCwd(
    deps.agentDeps.session.storageCwd,
    deps.agentDeps.session.id,
  );
  return { ctx, controller, start, preTokens, transcriptPath, before };
}

async function summarizeForCompact(
  deps: CompactOrchestrationDeps,
  run: CompactRun,
  opts: ForceCompactOptions | undefined,
): Promise<CompactSummary> {
  try {
    const provider = providers.get(run.ctx.provider);
    const summaryInjections = makeQueue();
    for (const injection of deps.injections.peek()) summaryInjections.push(injection);
    await ensureSessionOpening(run.ctx);
    const turn = assembleProviderTurn({
      ctx: run.ctx,
      provider,
      messages: deps.agentDeps.session.messages,
      injections: summaryInjections,
      config: deps.agentDeps.config,
    });
    // Pass the real agent harness so the summary request reuses the conversation
    // prompt-cache prefix (system + tools) instead of a summarizer-only system.
    return await summarizeConversation(
      run.ctx,
      deps.agentDeps.session.messages,
      turn.tools,
      opts?.customInstructions,
      opts?.onEvent,
      turn.harness,
    );
  } catch (err) {
    opts?.onCompactDone?.({
      mode: "failed",
      durationMs: Date.now() - run.start,
      truncatedMessages: 0,
      preTokens: run.preTokens,
      error: err instanceof Error ? err.message : String(err),
      cancelled: run.controller.signal.aborted,
    });
    throw err;
  } finally {
    if (deps.activeAbortController() === run.controller) deps.setActiveAbortController(null);
  }
}

async function applyCompactSummary(
  deps: CompactOrchestrationDeps,
  run: CompactRun,
  result: CompactSummary,
  opts: ForceCompactOptions | undefined,
): Promise<ForceCompactResult> {
  const formatted = renderCompactSummary(result.summary);
  if (!formatted || formatted === "Summary:" || formatted.length < 50) {
    const errorMsg = "Compaction failed: generated summary is empty or too short.";
    opts?.onCompactDone?.({
      mode: "failed",
      durationMs: Date.now() - run.start,
      truncatedMessages: 0,
      preTokens: run.preTokens,
      error: errorMsg,
    });
    throw new Error(errorMsg);
  }
  const includedVoiceCallTalk = summarizesVoiceCallTalk(deps.agentDeps.session.messages);
  const summaryMessage = compactSummaryUserMessage(result.summary, {
    transcriptPath: run.transcriptPath,
    includedVoiceCallTalk,
  });
  const compactBrokerState = deps.agentDeps.broker.read();
  const preservedImages = collectImageBlocks(deps.agentDeps.session.messages).slice(
    -POST_COMPACT_MAX_IMAGES,
  );
  const {
    blocks: rehydrationBlocks,
    liveTexts,
    restoredFiles,
  } = buildPostCompactRehydration(preservedImages);
  const newMessages: Message[] = [
    { role: "user", content: [{ type: "text", text: summaryMessage }] },
  ];
  if (rehydrationBlocks.length > 0) {
    newMessages.push({ role: "user", content: rehydrationBlocks });
  }
  const loadedTools = activeDeferredToolNames();
  const beforeTokens = estimateTokens(deps.agentDeps.session.messages);

  await appendRecord(deps.agentDeps.session, {
    type: "compaction_mark",
    ts: nowIso(),
    uuid: crypto.randomUUID(),
    summary_ref: result.summary,
    provider: compactBrokerState.provider,
    model: compactBrokerState.model,
    version: 1,
    preTokens: beforeTokens,
    trigger: "manual",
    ...(preservedImages.length > 0 ? { preservedImages } : {}),
    ...(includedVoiceCallTalk ? { includedVoiceCallTalk: true as const } : {}),
    continuationTexts: [summaryMessage, ...liveTexts],
    ...(loadedTools.length > 0 ? { loadedTools } : {}),
  });
  afterCompactionBoundary(deps.agentDeps.session);

  deps.agentDeps.session.messages.splice(0, deps.agentDeps.session.messages.length, ...newMessages);
  clearLastUsage();
  readSetClearExcept(
    MAIN_SCOPE,
    restoredFiles.map((file) => file.path),
  );
  pruneToolOutputArchiveForSession(deps.agentDeps.session);
  deps.injections.clear();
  const compactBoundaryIdx = deps.agentDeps.session.records.findLastIndex(
    (r) => r.type === "compaction_mark",
  );
  if (compactBoundaryIdx > 0) {
    deps.agentDeps.session.records.splice(0, compactBoundaryIdx);
  }
  deps.state.rapidRefillCount = 0;
  deps.state.rapidRefillBreakerOpen = false;
  deps.state.turnsSinceLast = 0;
  await fireConfiguredHooks(deps.agentDeps.config, "postCompact", {
    kind: "postCompact",
    ctx: {
      sessionId: deps.agentDeps.session.id,
      transcriptPath: run.transcriptPath,
      trigger: "manual",
    },
  });
  providers.get(run.ctx.provider).onCompactionSucceeded?.(run.ctx);
  const durationMs = Date.now() - run.start;
  opts?.onCompactDone?.({
    mode: "summary",
    durationMs,
    truncatedMessages: result.droppedMessages,
    preTokens: run.preTokens,
    summary: result.summary,
    restoredFiles,
  });
  return {
    dropped: run.before,
    truncated: result.droppedMessages,
    summary: result.summary,
    durationMs,
  };
}

/** Compacts a conversation too large to send; the result says whether a summary replaced it. */
export async function* forceCompactOnOverflow(
  deps: CompactOrchestrationDeps,
): AsyncGenerator<AgentEvent, boolean> {
  if (deps.agentDeps.session.messages.length === 0) return false;
  const state = deps.agentDeps.broker.read();
  const model = findModel({ provider: state.provider, model: state.model });
  const window = model ? resolveCompactWindow(model) : 0;
  const maxOutput = providerCompactOutputLimit({ provider: state.provider, model: state.model });
  const threshold = model
    ? modelAutoCompactTrigger({
        model,
        window,
        maxOutputTokens: maxOutput,
        provider: state.provider,
      })
    : 0;
  const preTokens = estimateTokens(deps.agentDeps.session.messages);
  yield { kind: "compact_start", preTokens, threshold, window };
  const queue = new AsyncStream<ProviderEvent>();
  let settled = false;
  const compactPromise = forceCompact(deps, {
    onEvent: (ev) => queue.push(ev),
  }).finally(() => {
    settled = true;
    queue.signal();
  });
  compactPromise.catch(() => {});
  for await (const ev of queue.iterate(() => settled)) {
    if (ev.kind === "retry_status") yield ev;
  }
  try {
    const result = await compactPromise;
    yield {
      kind: "compact_done",
      mode: "summary",
      droppedMessages: result.dropped,
      truncatedMessages: result.truncated,
      preTokens,
      durationMs: result.durationMs,
      summary: result.summary,
    };
    return true;
  } catch (err) {
    yield {
      kind: "compact_done",
      mode: "failed",
      droppedMessages: 0,
      truncatedMessages: 0,
      preTokens,
      durationMs: 0,
      error: err instanceof Error ? err.message : String(err),
    };
    return false;
  }
}
