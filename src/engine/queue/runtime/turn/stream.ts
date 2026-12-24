import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import { delegationListing } from "@/engine/model/facts/available-models.ts";
import { listEnabledHookEntries } from "@/engine/plugins/registry.ts";
import { QuotaExhaustedError } from "@/engine/providers/_shared/retry.ts";
import * as providers from "@/engine/providers/registry.ts";
import { runPromptClassifier } from "@/engine/queue/runtime/goal-evaluation.ts";
import { stopHookInput } from "@/engine/queue/runtime/hook-input.ts";
import { hookMemoryType } from "@/engine/queue/runtime/nested-memory.ts";
import { ensureSessionOpening } from "@/engine/queue/runtime/opening.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import {
  type StopConditionVerdict,
  stopConditionFeedback,
  UNSTATED_VERDICT_REASON,
} from "@/engine/queue/runtime/stop-hook-classifier.ts";
import {
  isStopHookActiveTurn,
  launchAsyncStopHook,
} from "@/engine/queue/runtime/stop-hook-rewake.ts";
import {
  runSyncStopHook,
  type SyncStopHookVerdict,
} from "@/engine/queue/runtime/stop-hook-sync.ts";
import { currentLocalISODate } from "@/engine/queue/runtime/turn-prompts.ts";
import {
  announceAvailability,
  availabilityNoticeRecord,
  sessionAvailability,
} from "@/engine/session/availability/index.ts";
import { announceOpeningChanges, openingNoticeRecord } from "@/engine/session/opening/index.ts";
import { appendRecord } from "@/engine/session/persist.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import { shrinkToolResultRecord } from "@/engine/session/state.ts";
import { beginMainModelRequest } from "@/engine/session/usage/model-request.ts";
import {
  type ContextUsageSnapshot,
  mergeContextUsageSnapshot,
} from "@/engine/session/usage/snapshot.ts";
import {
  applyToolOutputBudget,
  createToolOutputArchive,
} from "@/engine/tool-output-archive/index.ts";
import {
  captureOpeningFiles,
  providerToolDeclarations,
  runRound,
  type SessionOpening,
} from "@/engine/translator/index.ts";
import type { InjectionQueue } from "@/harness/composer/injections.ts";
import { isBackgroundSession } from "@/harness/routines/bg-session.ts";
import { openScratchpad } from "@/harness/routines/scratchpad.ts";
import { fireEntry } from "@/kernel/hooks/exec.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { loadRulesSync } from "@/kernel/permissions/persist.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { AgentEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { collectMemoryFiles } from "@/kernel/storage/memory/loader.ts";
import type { AgentDeps, TurnLoopHost } from "./types.ts";

const instructionHookPaths = new WeakMap<object, Set<string>>();

export interface TurnStreamDeps {
  agentDeps: AgentDeps;
  injections: InjectionQueue;
  cancelled(): boolean;
  turnId?: string;
  promptPosition?: PromptPosition;
  workflowRequested?: boolean;
  checkOpeningChanges?: boolean;
}

export function turnStreamDeps(host: TurnLoopHost): TurnStreamDeps {
  return {
    agentDeps: host.deps,
    injections: host.injections,
    cancelled: () => host.cancelled,
    ...(host.currentTurnId !== null ? { turnId: host.currentTurnId } : {}),
    ...(host.currentPromptPosition !== undefined
      ? { promptPosition: host.currentPromptPosition }
      : {}),
  };
}

async function fireNewInstructionHooks(deps: AgentDeps): Promise<void> {
  let loaded = instructionHookPaths.get(deps.session);
  if (!loaded) {
    loaded = new Set();
    instructionHookPaths.set(deps.session, loaded);
  }
  for (const file of collectMemoryFiles(deps.session.cwd)) {
    const memoryType = hookMemoryType(file.scope);
    if (memoryType === null || loaded.has(file.path)) continue;
    loaded.add(file.path);
    await fireConfiguredHooks(deps.config, "instructionsLoaded", {
      kind: "instructionsLoaded",
      ctx: {
        filePath: file.path,
        memoryType,
        loadReason: file.parent !== undefined ? "include" : "session_start",
        ...(file.parent !== undefined ? { parentFilePath: file.parent } : {}),
        sessionId: deps.session.id,
        cwd: deps.session.cwd,
      },
    });
  }
}

/**
 * What the session can load, or must know about its servers, changed since the
 * notices the conversation holds: the change joins the end of the conversation,
 * and its record lets a resume put it back at the same point.
 */
function announceSessionAvailability(
  deps: AgentDeps,
  ctx: RequestContext,
  declarations: readonly { name: string }[],
): void {
  const current = sessionAvailability(
    ctx,
    declarations.map((declaration) => declaration.name),
  );
  const notice = announceAvailability(deps.session.messages, current);
  if (notice !== null) appendRecord(deps.session, availabilityNoticeRecord(notice)).catch(() => {});
}

/**
 * The date and the instruction files are compared when the user opens a turn. The
 * scratchpad is compared on every request: a copied conversation opens with the
 * original's, and must never write there, whatever starts its first turn. So are the
 * models work may be handed to, which follow quota and can leave in the middle of a turn.
 */
async function announceSessionOpeningChanges(
  deps: AgentDeps,
  ctx: RequestContext,
  opening: SessionOpening,
  userOpenedTurn: boolean,
): Promise<void> {
  const notice = announceOpeningChanges(deps.session.messages, opening, {
    // A background session is told to write to its job directory instead.
    ...(isBackgroundSession() ? {} : { scratchpad: openScratchpad(ctx) }),
    modelListing: delegationListing(ctx, ctx.multiProvider === true),
    ...(userOpenedTurn
      ? { currentDate: currentLocalISODate(), files: captureOpeningFiles(deps.session.cwd) }
      : {}),
  });
  if (notice !== null) {
    await appendRecord(deps.session, openingNoticeRecord(notice)).catch(() => {});
  }
}

export async function* openProviderStream(
  deps: TurnStreamDeps,
  abortSignal?: AbortSignal,
): AsyncIterable<ProviderEvent> {
  const ctx = makeRequestContext(deps.agentDeps, deps.turnId, deps.promptPosition);
  if (abortSignal) ctx.abortSignal = abortSignal;
  await fireNewInstructionHooks(deps.agentDeps);
  const provider = providers.get(ctx.provider);
  if (!deps.agentDeps.session.toolOutputArchive) {
    deps.agentDeps.session.toolOutputArchive = createToolOutputArchive();
  }
  const budgetMessages = await applyToolOutputBudget(
    deps.agentDeps.session.messages,
    deps.agentDeps.session.toolOutputArchive,
    (records) => {
      for (const record of records) {
        shrinkToolResultRecord(deps.agentDeps.session, record.toolUseId, record.replacement);
        appendRecord(deps.agentDeps.session, {
          type: "content_replacement",
          ts: nowIso(),
          kind: record.kind,
          toolUseId: record.toolUseId,
          replacement: record.replacement,
        }).catch(() => {});
      }
    },
  );
  deps.agentDeps.session.messages.splice(
    0,
    deps.agentDeps.session.messages.length,
    ...budgetMessages,
  );
  // Persist the task-tools reminder into the live history (once per round, before
  // assembly) rather than appending it to a throwaway compose copy. Because it now
  // lives in session.messages, it survives to the next round: the history-scanning
  // throttle keeps it from re-firing, and the trailing cache breakpoint stays
  // anchored on stable content instead of a reminder that vanished.
  const workflowRequested = deps.workflowRequested ?? false;
  const effectiveTools = providerToolDeclarations(provider, deps.agentDeps.config, {
    workflowRequested,
    model: ctx.model,
    sessionId: ctx.sessionId,
    mainAgent: ctx.agentOwnerId === undefined && ctx.isForkChild !== true,
    permissionRules: loadRulesSync(ctx.cwd),
    ...(ctx.multiProvider !== undefined ? { multiProvider: ctx.multiProvider } : {}),
  });
  announceSessionAvailability(deps.agentDeps, ctx, effectiveTools);
  const { opening, created } = await ensureSessionOpening(ctx, deps.agentDeps.session);
  if (!created && opening !== null) {
    await announceSessionOpeningChanges(
      deps.agentDeps,
      ctx,
      opening,
      deps.checkOpeningChanges === true,
    );
  }
  let recordUsage: (
    usage: Partial<import("@/kernel/std/types/message.ts").MessageUsageSnapshot>,
  ) => void = () => {};
  // Stamp each attempt's message_start with the route and the account that opened
  // it: a route or sign-in switch mid-stream must not reclassify bytes this
  // attempt produces.
  let requestAccount = "";
  for await (const event of runRound({
    ctx,
    provider,
    assemble: {
      workflowRequested,
      messages: deps.agentDeps.session.messages,
      injections: deps.injections,
      config: deps.agentDeps.config,
    },
    persistAssembledTurn: true,
    retryOpts: { reportWaiting: ctx.agentOwnerId === undefined && ctx.isForkChild !== true },
    onRequestBuilt: (body) => {
      requestAccount = producedAccount(ctx, ctx.provider);
      if (ctx.agentOwnerId === undefined && ctx.isForkChild !== true) {
        recordUsage = beginMainModelRequest(ctx.sessionId, body);
      }
    },
  })) {
    if (event.kind === "usage") recordUsage(event);
    yield event.kind === "message_start"
      ? { ...event, provider: ctx.provider, model: ctx.model, account: requestAccount }
      : event;
  }
}

export type StopPromptHookOutcome = "allow" | "block" | "stop";

async function recordStopHookFeedback(deps: AgentDeps, text: string): Promise<void> {
  deps.session.messages.push({
    role: "user",
    content: [{ type: "text", text }],
  });
  await appendRecord(deps.session, {
    type: "user_message",
    ts: nowIso(),
    content: text,
    isMeta: true,
    modelOnly: true,
  }).catch(() => {});
}

export async function* fireStopPromptHooks(
  deps: TurnStreamDeps,
  abortSignal?: AbortSignal,
): AsyncGenerator<AgentEvent, StopPromptHookOutcome> {
  const entries = [...(deps.agentDeps.config.hooks?.stop ?? []), ...listEnabledHookEntries("stop")];
  if (entries.length === 0) return "allow";
  let blocked = false;
  let stopped = false;
  const currentOutcome = (): StopPromptHookOutcome =>
    stopped ? "stop" : blocked ? "block" : "allow";
  const hookInput = stopHookInput(deps.agentDeps, isStopHookActiveTurn());
  for (const entry of entries) {
    // Command-type Stop hooks flagged async/asyncRewake launch in the
    // background at turn end — never blocking it. An asyncRewake hook that
    // later exits 2 enqueues a rewake task-notification (stop-hook-rewake.ts).
    // A plain command hook runs synchronously: exit 2 blocks the stop and
    // feeds its stderr back to the model; other exits are silent.
    if (entry.type === undefined || entry.type === "command") {
      const takenAsync = launchAsyncStopHook({
        entry,
        interactive: getRuntimeKind() !== "print",
        hookInput,
      });
      if (takenAsync) continue;
      if (deps.cancelled() || abortSignal?.aborted) return currentOutcome();
      let verdict: SyncStopHookVerdict;
      try {
        verdict = await runSyncStopHook(entry, hookInput);
      } catch (err) {
        yield {
          kind: "error",
          error: `stop-hook command error: ${err instanceof Error ? err.message : String(err)}`,
        };
        continue;
      }
      if (verdict.kind === "failed") {
        yield { kind: "error", error: `stop hook failed: ${verdict.message}` };
        continue;
      }
      if (verdict.kind === "stop") {
        stopped = true;
        continue;
      }
      if (verdict.kind !== "block") continue;
      blocked = true;
      await recordStopHookFeedback(deps.agentDeps, `Stop hook feedback:\n${verdict.feedback}`);
      yield { kind: "error", error: `stop hook blocked: ${verdict.feedback}` };
      continue;
    }
    if (entry.type === "agent" || entry.type === "http") {
      if (deps.cancelled() || abortSignal?.aborted) return currentOutcome();
      const outcome = await fireEntry(entry, { kind: "stop", ctx: hookInput });
      if (outcome.kind !== "prompt_blocked") continue;
      if (entry.type === "http") {
        stopped = true;
        continue;
      }
      blocked = true;
      await recordStopHookFeedback(deps.agentDeps, `Stop hook feedback:\n${outcome.reason}`);
      yield { kind: "error", error: `stop hook blocked: ${outcome.reason}` };
      continue;
    }
    if (entry.type !== "prompt") continue;
    if (deps.cancelled() || abortSignal?.aborted) return currentOutcome();
    let verdict: StopConditionVerdict;
    try {
      verdict = await runPromptClassifier(
        {
          session: deps.agentDeps.session,
          config: deps.agentDeps.config,
          ctx: makeRequestContext(deps.agentDeps, deps.turnId, deps.promptPosition),
          cancelled: deps.cancelled,
          ...(abortSignal ? { abortSignal } : {}),
        },
        entry.prompt,
      );
    } catch (err) {
      if (deps.cancelled() || abortSignal?.aborted) return currentOutcome();
      if (err instanceof QuotaExhaustedError) {
        yield {
          kind: "quota_exhausted",
          provider: err.provider,
          model: err.model,
          resetEpochMs: err.resetEpochMs,
          message: err.message,
        };
        return currentOutcome();
      }
      yield {
        kind: "error",
        error: `stop-hook prompt error: ${err instanceof Error ? err.message : String(err)}`,
      };
      continue;
    }
    if (verdict.ok || verdict.impossible === true) continue;
    blocked = true;
    const feedback = stopConditionFeedback({
      condition: entry.prompt,
      reason: verdict.reason,
      messages: deps.agentDeps.session.messages,
    });
    await recordStopHookFeedback(deps.agentDeps, feedback);
    yield {
      kind: "error",
      error: `stop hook blocked: ${verdict.reason ?? UNSTATED_VERDICT_REASON}`,
    };
  }
  return currentOutcome();
}

export type AssistantUsageSnap = ContextUsageSnapshot;

export function mergeUsageSnap(
  prev: AssistantUsageSnap | null,
  ev: ProviderEvent & { kind: "usage" },
): AssistantUsageSnap {
  return mergeContextUsageSnapshot(
    prev ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    },
    ev,
  );
}
