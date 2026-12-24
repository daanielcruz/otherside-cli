import { chainedRequestId, producedAccount } from "@/engine/accounts/session-sign-in.ts";
import {
  compileOutputSchema,
  STRUCTURED_OUTPUT_FORCING_INSTRUCTION,
  STRUCTURED_OUTPUT_NUDGE_MESSAGE,
  STRUCTURED_OUTPUT_TOOL_NAME,
} from "@/engine/background/subagents/structured-output.ts";
import {
  answerParkedTask,
  listRunning as listRunningBackgroundTasks,
  observeTaskForkStatus,
  runsAsBackgroundAgent,
  setRoute,
  setTaskParked,
} from "@/engine/background/tasks/background.ts";
import { wrapNotificationForModel } from "@/engine/background/tasks/notification.ts";
import { agentRunRoute } from "@/engine/background/tasks/progress.ts";
import { listWorkflowTasks } from "@/engine/background/workflows/runtime/store/store.ts";
import { DECLINED_REQUEST_TEXT } from "@/engine/contract/defaults/withheld-refusals.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  automaticCompactionAllowed,
  contextRoomFor,
} from "@/engine/queue/runtime/compact/support.ts";
import { availabilityNoticeRecord } from "@/engine/session/availability/index.ts";
import { RAPID_REFILL_FAILURE_TEXT } from "@/engine/session/compact/index.ts";
import type { UsageSnapshot } from "@/engine/session/compact/token-count.ts";
import { releaseForkChain } from "@/engine/session/infra.ts";
import { openingNoticeRecord } from "@/engine/session/opening/index.ts";
import { appendAgentRecordRaw } from "@/engine/session/persist.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import { appendDelegatedSpend } from "@/engine/session/usage/delegated-spend.ts";
import { type UsageStoreDelta, usageRecordFromDelta } from "@/engine/session/usage/store.ts";
import { killShellsForOwner } from "@/engine/tools/builtins/bash.ts";
import { clearDeferredAnnouncementsForScope } from "@/engine/tools/deferred.ts";
import type { ProviderToolDeclaration } from "@/engine/translator/index.ts";
import { sanitizeMessages } from "@/engine/translator/index.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { mcpCallIdentity } from "@/kernel/mcp/index.ts";
import { waitForOwnerProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { throwIfAborted } from "@/kernel/std/stream/abort.ts";
import type { ForkEventSink } from "@/kernel/std/types/events.ts";
import {
  assistantTextBlocksFromRuns,
  type ContentBlock,
  type Message,
  responseMessages,
} from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  handedOverCommandsMessage,
  handOverCommands,
  waitForRunRelease,
} from "./command-handover.ts";
import {
  type CompactForkOptions,
  compactFork,
  type ForkCompactOutcome,
  isForkOverBlockingLimit,
  maybeCompactFork,
  maybeMicroCompactFork,
} from "./compact.ts";
import { announceForkAvailability, announceForkScratchpad, composeForkSystem } from "./compose.ts";
import {
  DEGENERATE_TOOL_LOOP_MESSAGE,
  FORK_PROMPT_TOO_LONG_MESSAGE,
  FORK_RAPID_REFILL_TURN_SPAN,
  MAX_DEGENERATE_TOOL_CALLS,
  MAX_FORK_COMPACT_FAILURES,
  MAX_FORK_RAPID_REFILLS,
  STRUCTURED_OUTPUT_RETRIES_EXCEEDED,
} from "./constants.ts";
import { buildSubagentBaseDeclarations, withStructuredOutputDeclaration } from "./declarations.ts";
import {
  fireSubagentStartHooks,
  fireSubagentStopHooks,
  registerAgentHooks,
  subagentStopInput,
} from "./hooks.ts";
import { buildForkMessages } from "./messages.ts";
import { continuesParentPrefix, forkRequestContext } from "./parent-turn.ts";
import { injectQueuedUserInput } from "./queued-input.ts";
import { withGuaranteedReport } from "./report.ts";
import { isTooShortForReturn, SHORT_RETURN_REPROMPT_MESSAGE } from "./return-quality.ts";
import { multiProviderEnabled } from "./route-override.ts";
import { withSidechainMetadata } from "./sidechain.ts";
import { pendingAgentSteerCount, waitForAgentSteer } from "./steering.ts";
import { consumeForkStream, finishForkError, finishQuotaExhausted } from "./stream-consumer.ts";
import { maxStructuredOutputRetries } from "./structured-retries.ts";
import {
  applyForkToolResultBudget,
  dispatchForkToolCalls,
  type ForkToolDispatchState,
} from "./tool-dispatch.ts";
import type { ForkSpec, SidechainRecord, SubagentResult } from "./types.ts";

// Whether a fork whose turn ended stays alive for running work of its own, so
// that work's completion routes back here instead of stranding. An agent or a
// launched workflow keyed to this fork id always holds it. Its own background
// commands hold it only while it runs as a background agent, which answers and
// stays alive for them; any other run ends, and the end of the run stops them.
// This is the keepalive contract — exported for direct regression coverage.
export function waitsOnOwnedWork(ownerId: string): boolean {
  const owned = listRunningBackgroundTasks().filter((task) => task.ownerId === ownerId);
  if (owned.some((task) => task.kind === "agent")) return true;
  if (owned.some((task) => task.kind === "shell") && runsAsBackgroundAgent(ownerId)) return true;
  return listWorkflowTasks().some((task) => task.ownerId === ownerId && task.status === "running");
}

// Owned work whose result the fork's answer still waits on: an agent that has
// not answered yet (or is already waking on a steer/notification), or a
// workflow. Background commands and idle answered agents keep the fork alive
// without holding its answer back.
export function hasOwnedWorkAwaitingAnswer(ownerId: string): boolean {
  const awaitedAgent = listRunningBackgroundTasks().some((task) => {
    if (task.ownerId !== ownerId || task.kind !== "agent") return false;
    if (task.answeredAt === undefined) return true;
    const childScope = task.forkId ?? task.id;
    return pendingAgentSteerCount(childScope) > 0 || hasPendingOwnedNotification(childScope);
  });
  if (awaitedAgent) return true;
  return listWorkflowTasks().some((task) => task.ownerId === ownerId && task.status === "running");
}

function hasPendingOwnedNotification(ownerId: string): boolean {
  return emitQueue
    .peek({ ownerId })
    .some((item) => item.target === "inventory" && item.payload.kind === "task_notification_xml");
}

export async function runForkLoopInContext(
  spec: ForkSpec,
  forkId: string,
  ctx: RequestContext,
  /** Shapes a report as the caller reads it. */
  presentAnswer: (report: string) => string = (report) => report,
): Promise<SubagentResult> {
  const { name, body, allowSet, prompt, description, sink } = spec;
  const provider = providers.get(ctx.provider);
  const emit = (event: Parameters<ForkEventSink>[0]): void => {
    if (ctx.bgTaskId && "forkId" in event && event.forkId === forkId)
      observeTaskForkStatus(ctx.bgTaskId, {
        event,
        cwd: ctx.cwd,
        multiProvider: multiProviderEnabled(ctx),
      });
    sink?.(event);
  };
  const parentRef = spec.parentToolCallId ? { parentToolCallId: spec.parentToolCallId } : {};

  emit({
    kind: "fork_start",
    forkId,
    name,
    ...agentRunRoute(ctx),
    ...(ctx.effort !== null ? { effort: ctx.effort } : {}),
    ...(description ? { description } : {}),
    ...parentRef,
  });

  let sidechainWriteTail: Promise<void> = Promise.resolve();
  const reportPersistError = (err: unknown): void => {
    const error = err instanceof Error ? err.message : String(err);
    const event: Parameters<ForkEventSink>[0] = {
      kind: "sidechain_persist_error",
      agentId: spec.agentId ?? forkId,
      error,
      ...(spec.parentToolCallId ? { parentToolCallId: spec.parentToolCallId } : {}),
    };
    emit(event);
  };
  const appendSidechainRecord = (record: SidechainRecord): void => {
    const nextRecord = withSidechainMetadata(record, spec);
    sidechainWriteTail = sidechainWriteTail
      .then(() =>
        appendAgentRecordRaw(
          {
            cwd: ctx.originalCwd ?? ctx.cwd,
            sessionId: ctx.sessionId,
            agentId: forkId,
          },
          nextRecord,
        ),
      )
      .catch(reportPersistError);
  };
  const recordSpend = (spend: UsageStoreDelta): void => {
    appendSidechainRecord(usageRecordFromDelta(spend));
    sidechainWriteTail = sidechainWriteTail
      .then(() => appendDelegatedSpend({ ...spend, cwd: ctx.originalCwd ?? ctx.cwd }))
      .catch(reportPersistError);
  };
  const finish = async (event: Parameters<ForkEventSink>[0], result: SubagentResult) => {
    emit(event);
    await sidechainWriteTail;
    return result;
  };

  appendSidechainRecord({
    type: "user_message",
    ts: nowIso(),
    content: prompt,
    provider: ctx.provider,
    model: ctx.model,
    ...(spec.promptInlineImages !== undefined && spec.promptInlineImages.length > 0
      ? { inlineImages: spec.promptInlineImages }
      : {}),
    ...(spec.promptAgentMessage !== undefined ? { agentMessage: spec.promptAgentMessage } : {}),
  });

  let compiledSchema: ReturnType<typeof compileOutputSchema> | null = null;
  if (!spec.inheritParentTurn && spec.outputSchema !== undefined) {
    const compiled = compileOutputSchema(spec.outputSchema);
    if (compiled.kind === "invalid") {
      return await finish(
        {
          kind: "fork_complete",
          forkId,
          output: `agent({schema}) received an invalid JSON Schema: ${compiled.error}`,
          isError: true,
          ...parentRef,
        },
        {
          output: `agent({schema}) received an invalid JSON Schema: ${compiled.error}`,
          isError: true,
        },
      );
    }
    compiledSchema = compiled;
  }

  const { parentTurn, declarations: baseDeclarations } = buildSubagentBaseDeclarations(spec, ctx);
  const carriesParentPrefix = continuesParentPrefix(parentTurn, ctx);
  const declarations: ProviderToolDeclaration[] =
    compiledSchema !== null && spec.outputSchema !== undefined
      ? withStructuredOutputDeclaration(baseDeclarations, spec.outputSchema)
      : baseDeclarations;

  const fork: Message[] =
    spec.initialMessages ?? buildForkMessages(ctx, name, body, prompt, spec.skillMessages);
  if (!parentTurn && fork[0]?.role !== "system") {
    fork.unshift({
      role: "system",
      content: composeForkSystem({ ctx, name, body, firstPrompt: prompt }),
    });
  }
  // What the agent can load is announced at its creation; a fork that carries on
  // a conversation hears only how its own set differs from what that one was told.
  const announceAvailability = (): void => {
    const notice = announceForkAvailability(fork, ctx, spec, declarations);
    if (notice !== null) appendSidechainRecord(availabilityNoticeRecord(notice));
  };
  announceAvailability();
  // The inherited prompt names the session's scratchpad, and other forks run beside
  // this one: it is told, after the conversation it carries, which folder is its own.
  const announceScratchpad = (): void => {
    if (!parentTurn) return;
    const notice = announceForkScratchpad(fork, ctx, forkId);
    if (notice !== null) appendSidechainRecord(openingNoticeRecord(notice));
  };
  announceScratchpad();
  if (compiledSchema !== null) {
    fork.push({
      role: "user",
      content: [{ type: "text", text: STRUCTURED_OUTPUT_FORCING_INSTRUCTION }],
    });
  }

  const hookHandlers = registerAgentHooks(forkId, ctx.sessionId, spec.agentHooks, name);
  await fireSubagentStartHooks(forkId, ctx.sessionId, spec.agentId ?? name);

  let lastText = "";
  let compactFailures = 0;
  let lastCompactTurn: number | null = null;
  let lastForkUsage: UsageSnapshot | null = null;
  // A request the provider refuses for a full context compacts and goes out
  // again once; a second refusal in a row ends the fork.
  let compactedAfterRefusal = false;
  let rapidRefills = 0;
  let expandReprompts = 0;
  let lastRequestAt = Date.now();
  let ownedCompletionGraceUsed = false;
  let lastTurnStopReason = "stop";
  let lastTurnOutputTokens = 0;
  const maxStructuredRetries = maxStructuredOutputRetries();
  let dispatchState: ForkToolDispatchState = {
    degenerateToolCalls: 0,
    lastFailingSignature: null,
    structuredOutputRetries: 0,
    lastStructuredError: null,
    structuredValue: undefined,
    structuredOutputConsumed: false,
  };

  const failStructuredOutputRetries = (): Promise<SubagentResult> => {
    const detail =
      dispatchState.lastStructuredError !== null
        ? ` — last schema error: ${dispatchState.lastStructuredError}`
        : "";
    const output = `Reached maximum StructuredOutput retries (${maxStructuredRetries})${detail}`;
    appendSidechainRecord({
      type: "assistant_message",
      ts: nowIso(),
      content: output,
      provider: ctx.provider,
      model: ctx.model,
    });
    return finish(
      { kind: "fork_complete", forkId, output, isError: true, ...parentRef },
      { output, isError: true, stopReason: STRUCTURED_OUTPUT_RETRIES_EXCEEDED },
    );
  };

  // Every compaction attempt, before a send or after a refusal, feeds the same
  // failure circuit and rapid-refill breaker.
  const recordCompactOutcome = (outcome: ForkCompactOutcome, turn: number): void => {
    if (outcome === "skipped" || typeof outcome === "object") return;
    if (outcome === "failed") {
      compactFailures += 1;
      return;
    }
    compactFailures = 0;
    if (lastCompactTurn !== null && turn - lastCompactTurn < FORK_RAPID_REFILL_TURN_SPAN) {
      rapidRefills += 1;
    } else {
      rapidRefills = 0;
    }
    lastCompactTurn = turn;
    // The stale usage snapshot no longer describes the (now much smaller)
    // fork transcript, and the compacted messages carry no `usage` stamp, so
    // leaving it set would make the very next token estimate report the
    // pre-compaction size. Clearing it forces a fresh rough estimate from the
    // compacted messages themselves.
    lastForkUsage = null;
  };

  const reportForkSpend = (usage: UsageSnapshot, includeContextTokens: boolean): void => {
    emit({
      kind: "fork_usage",
      forkId,
      provider: ctx.provider,
      model: ctx.model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      thoughtTokens: usage.thoughtTokens ?? 0,
      cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
      cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
      ...(includeContextTokens && usage.contextTokens !== undefined
        ? { contextTokens: usage.contextTokens }
        : {}),
      ...parentRef,
    });
    recordSpend({
      provider: ctx.provider,
      model: ctx.model,
      sessionId: ctx.sessionId,
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        thoughtTokens: usage.thoughtTokens ?? 0,
        cacheCreationInputTokens: usage.cacheCreationInputTokens ?? 0,
        cacheReadInputTokens: usage.cacheReadInputTokens ?? 0,
      },
      requestCount: 1,
      at: nowIso(),
    });
  };

  const refreshForkSystem = (): void => {
    if (!parentTurn && fork[0]?.role === "system") {
      const prevRequestId = chainedRequestId(fork, producedAccount(ctx, ctx.provider));
      fork[0] = {
        role: "system",
        content: composeForkSystem({
          ctx,
          name,
          body,
          firstPrompt: prompt,
          ...(prevRequestId ? { previousRequestId: prevRequestId } : {}),
        }),
      };
    }
  };

  let forkConfig: { autoCompact?: boolean };
  try {
    forkConfig = resolveConfig(ctx.cwd);
  } catch {
    forkConfig = {};
  }

  const buildCompactOptions = (): CompactForkOptions => ({
    harness: parentTurn ? parentTurn.harness : null,
    forkId,
    needsStructuredOutput: compiledSchema !== null && !dispatchState.structuredOutputConsumed,
    appendSidechainRecord,
    onCompactUsage: (usage) => reportForkSpend(usage, false),
  });

  const pushUserNudge = (message: string): void => {
    fork.push({ role: "user", content: [{ type: "text", text: message }] });
    appendSidechainRecord({
      type: "user_message",
      ts: nowIso(),
      content: message,
      provider: ctx.provider,
      model: ctx.model,
    });
  };

  const runStart = Date.now();
  // What the caller reads as this fork's answer: its last reply, never empty.
  const finalReport = (): string =>
    withGuaranteedReport(
      body,
      lastText.length > 0 ? lastText : "(Subagent completed but returned no output.)",
    );

  try {
    for (let turn = 0; ; turn++) {
      for (const declaration of buildSubagentBaseDeclarations(spec, ctx, parentTurn).declarations) {
        if (!declarations.some((existing) => existing.name === declaration.name)) {
          const structuredIndex = declarations.findIndex(
            (existing) => existing.name === STRUCTURED_OUTPUT_TOOL_NAME,
          );
          declarations.splice(
            structuredIndex < 0 ? declarations.length : structuredIndex,
            0,
            declaration,
          );
        }
      }
      throwIfAborted(ctx.abortSignal);
      if (spec.maxTurns !== undefined && turn >= spec.maxTurns) {
        // A fork keeps itself alive while it owns running background work so the
        // completion routes back here (the keepalive park below). Hitting
        // maxTurns at that exact boundary must not strand a completion the fork
        // explicitly waited for — otherwise it reroutes to main with no context
        // and the fork's answer omits it. Grant one final turn to drain and
        // answer over the pending completion, then stop. Single-shot so a
        // spawn-wait loop cannot outrun the cap.
        if (ownedCompletionGraceUsed || !hasPendingOwnedNotification(forkId)) break;
        ownedCompletionGraceUsed = true;
      }

      const ownedNotifications = emitQueue
        .takeForOwner(forkId)
        .map((item) => (item.payload.kind === "task_notification_xml" ? item.payload.text : null))
        .filter((text): text is string => text !== null);
      if (ownedNotifications.length > 0) {
        fork.push({
          role: "user",
          content: ownedNotifications.map((text) => ({
            type: "text",
            text: wrapNotificationForModel(text),
          })),
        });
        for (const text of ownedNotifications) {
          appendSidechainRecord({
            type: "user_message",
            ts: nowIso(),
            content: wrapNotificationForModel(text),
            provider: ctx.provider,
            model: ctx.model,
          });
        }
      }

      injectQueuedUserInput({ spec, fork, ctx, appendSidechainRecord });
      const budgetFork = await applyForkToolResultBudget(fork, ctx, appendSidechainRecord);
      if (budgetFork !== fork) fork.splice(0, fork.length, ...budgetFork);

      if (turn > 0 && automaticCompactionAllowed(forkConfig)) {
        maybeMicroCompactFork(fork, ctx, lastForkUsage, appendSidechainRecord);
      }
      if (turn > 0 && rapidRefills >= MAX_FORK_RAPID_REFILLS) {
        appendSidechainRecord({
          type: "assistant_message",
          ts: nowIso(),
          content: RAPID_REFILL_FAILURE_TEXT,
          provider: ctx.provider,
          model: ctx.model,
        });
        return await finish(
          {
            kind: "fork_complete",
            forkId,
            output: RAPID_REFILL_FAILURE_TEXT,
            isError: true,
            ...parentRef,
          },
          { output: RAPID_REFILL_FAILURE_TEXT, isError: true },
        );
      }
      if (compactFailures >= MAX_FORK_COMPACT_FAILURES) {
        // Re-arm once enough turns have passed since the last compact attempt
        // without a rapid refill — mirrors the main session breaker
        // (queue/runtime/compact/auto.ts): left permanently open, 3 transient
        // failures (e.g. a network blip) would disable compaction for the
        // rest of the fork run, so the transcript grows unbounded until it
        // 400s. A genuine repeat failure just re-trips it.
        const turnsSinceLastCompact = lastCompactTurn === null ? turn : turn - lastCompactTurn;
        if (turnsSinceLastCompact >= FORK_RAPID_REFILL_TURN_SPAN) {
          compactFailures = 0;
        }
      }

      const streamCtx = forkRequestContext(ctx, carriesParentPrefix);
      // The blocking-limit guard runs on every turn, including turn 0: a fork
      // that inherits a near-full parent transcript (dispatchFork) can be over
      // the ceiling before it ever sends a request, so the regular turn > 0
      // gate below must not be the only path into a compaction attempt.
      const overBlockingLimitBeforeCompact = isForkOverBlockingLimit(fork, ctx, lastForkUsage);
      if (
        (turn > 0 || overBlockingLimitBeforeCompact) &&
        compactFailures < MAX_FORK_COMPACT_FAILURES &&
        automaticCompactionAllowed(forkConfig)
      ) {
        refreshForkSystem();
        const outcome = await maybeCompactFork(
          fork,
          streamCtx,
          lastForkUsage,
          declarations,
          buildCompactOptions(),
        );
        if (typeof outcome === "object" && outcome.kind === "quota_exhausted") {
          return (await finishQuotaExhausted({ emit, finish, forkId, parentRef }, outcome.event))
            .result;
        }
        recordCompactOutcome(outcome, turn);
      }
      if (
        overBlockingLimitBeforeCompact &&
        (compactFailures >= MAX_FORK_COMPACT_FAILURES ||
          isForkOverBlockingLimit(fork, ctx, lastForkUsage))
      ) {
        appendSidechainRecord({
          type: "assistant_message",
          ts: nowIso(),
          content: FORK_PROMPT_TOO_LONG_MESSAGE,
          provider: ctx.provider,
          model: ctx.model,
        });
        return await finish(
          {
            kind: "fork_complete",
            forkId,
            output: FORK_PROMPT_TOO_LONG_MESSAGE,
            isError: true,
            ...parentRef,
          },
          { output: FORK_PROMPT_TOO_LONG_MESSAGE, isError: true },
        );
      }
      throwIfAborted(ctx.abortSignal);
      announceAvailability();
      announceScratchpad();
      refreshForkSystem();
      const requestMessages = parentTurn
        ? provider.composeMessages(
            parentTurn.harness,
            // The inherited parent transcript can reference tools this fork
            // never declares (e.g. fork-disallowed ones the parent loaded via
            // ToolSearch); scope preservation to the fork's own declarations
            // or the provider rejects the request at pre-flight.
            sanitizeMessages(fork, {
              preserveToolReferences: isClaudeMessagesRoute(provider.id),
              declaredToolNames: new Set(declarations.map((declaration) => declaration.name)),
            }),
            ctx,
          )
        : provider.applyTrailingCacheControl
          ? provider.applyTrailingCacheControl(fork, ctx)
          : fork;
      // A builder, not a pre-built body: each retry re-translates the request,
      // so a per-session recovery flagged by recoverableError (e.g. dropping a
      // rejected reasoning replay) reaches the retried attempt.
      const stream = streamWithRetry(streamCtx, provider, () => {
        // A sign-in may change while parked or waiting to retry. Only this fork's own
        // task follows it, never a task inherited through the spawning context.
        if (!streamCtx.abortSignal?.aborted) setRoute(forkId, agentRunRoute(streamCtx));
        lastRequestAt = Date.now();
        return provider.translateRequest(streamCtx, requestMessages, declarations);
      });

      const streamOutcome = await consumeForkStream({
        stream,
        streamSignal: ctx.abortSignal,
        ctx,
        forkId,
        parentRef,
        emit,
        finish,
        appendSidechainRecord,
      });
      if (streamOutcome.kind === "finished") return streamOutcome.result;
      if (streamOutcome.kind === "context_full") {
        if (!compactedAfterRefusal && automaticCompactionAllowed(forkConfig)) {
          compactedAfterRefusal = true;
          const outcome = await compactFork(fork, streamCtx, declarations, buildCompactOptions());
          if (typeof outcome === "object" && outcome.kind === "quota_exhausted") {
            return (await finishQuotaExhausted({ emit, finish, forkId, parentRef }, outcome.event))
              .result;
          }
          recordCompactOutcome(outcome, turn);
          if (outcome === "compacted") {
            // The refused request produced no round of work against the turn limit.
            turn--;
            continue;
          }
        }
        return await finishForkError(
          { finish, forkId, parentRef },
          streamOutcome.error,
          streamOutcome.meta,
        );
      }
      compactedAfterRefusal = false;

      const {
        text,
        textRuns,
        thinking,
        thinkingSignature,
        toolCalls,
        hostedTools,
        stopReason,
        refusalExplanation,
        usage,
      } = streamOutcome;
      lastTurnStopReason = stopReason;
      lastTurnOutputTokens = usage.outputTokens;

      const reportedSpend = usage.inputTokens > 0 || usage.outputTokens > 0;
      const reportedUsage = reportedSpend || usage.contextTokens !== undefined;
      if (reportedSpend) reportForkSpend(usage, true);
      if (reportedUsage) lastForkUsage = usage;

      if (text.length > 0) lastText = text;

      const account = producedAccount(ctx, ctx.provider);
      const blocks: ContentBlock[] = [];
      if (thinking.length > 0 || thinkingSignature.length > 0) {
        const block: Extract<ContentBlock, { type: "thinking" }> = {
          type: "thinking",
          text: thinking,
          producedBy: ctx.provider,
          producedModel: ctx.model,
        };
        if (thinkingSignature) block.signature = thinkingSignature;
        if (account) block.producedAccount = account;
        blocks.push(block);
      }
      if (text.length > 0) {
        blocks.push(...assistantTextBlocksFromRuns(textRuns, text));
      }
      if (
        text.length > 0 ||
        thinking.length > 0 ||
        thinkingSignature.length > 0 ||
        usage.contextTokens !== undefined
      ) {
        appendSidechainRecord({
          type: "assistant_message",
          ts: nowIso(),
          content: text,
          ...(textRuns.length > 0 ? { textRuns } : {}),
          provider: ctx.provider,
          model: ctx.model,
          ...(usage.contextTokens !== undefined
            ? {
                // Spend is recorded separately above; this stamp restores only context.
                usage: {
                  input_tokens: 0,
                  output_tokens: 0,
                  thought_tokens: 0,
                  cache_creation_input_tokens: 0,
                  cache_read_input_tokens: 0,
                  request_count: 0,
                  contextTokens: usage.contextTokens,
                },
              }
            : {}),
          ...(thinking.length > 0 ? { thinking } : {}),
          // A resume replays the thought only with its signature and the account it is bound to.
          ...(thinkingSignature.length > 0 ? { thinkingSignature } : {}),
          ...(account ? { producedAccount: account } : {}),
        });
      }
      for (const c of [...hostedTools, ...toolCalls]) {
        blocks.push({
          type: "tool_use",
          id: c.id,
          name: c.name,
          input: c.input,
        });
        const mcpIdentity = mcpCallIdentity(c.name);
        appendSidechainRecord({
          type: "tool_call",
          ts: nowIso(),
          tool_name: c.name,
          args: c.input,
          call_id: c.id,
          ...(mcpIdentity ? { mcpIdentity } : {}),
          provider: ctx.provider,
          model: ctx.model,
        });
      }
      if (blocks.length > 0 || usage.contextTokens !== undefined) {
        const reply: Message = {
          role: "assistant",
          content: blocks,
          // The latest response supersedes the context inherited from the parent transcript.
          ...(reportedUsage ? { usage } : {}),
          producedBy: ctx.provider,
          producedModel: ctx.model,
          ...(account ? { producedAccount: account } : {}),
          ...(streamCtx.responseRequestId ? { requestId: streamCtx.responseRequestId } : {}),
        };
        fork.push(...responseMessages(reply, hostedTools));
      }

      if (hostedTools.length > 0) {
        for (const call of hostedTools) {
          appendSidechainRecord({
            type: "tool_result",
            ts: nowIso(),
            call_id: call.id,
            result: call.result.content,
            is_error: call.result.isError,
          });
        }
      }

      if (stopReason === "refusal") {
        const refusalOut =
          refusalExplanation && refusalExplanation.trim().length > 0
            ? refusalExplanation
            : DECLINED_REQUEST_TEXT;
        appendSidechainRecord({
          type: "assistant_message",
          ts: nowIso(),
          content: refusalOut,
          provider: ctx.provider,
          model: ctx.model,
        });
        return await finish(
          {
            kind: "fork_complete",
            forkId,
            output: refusalOut,
            isError: true,
            ...parentRef,
          },
          { output: refusalOut, isError: true, stopReason: "refusal" },
        );
      }

      if (stopReason !== "tool_calls" || toolCalls.length === 0) {
        const hasNextTurn = spec.maxTurns === undefined || turn + 1 < spec.maxTurns;
        const canGraceTurn = !hasNextTurn && !ownedCompletionGraceUsed;
        if (hasPendingOwnedNotification(forkId) && (hasNextTurn || canGraceTurn)) continue;
        if (hasNextTurn && injectQueuedUserInput({ spec, fork, ctx, appendSidechainRecord })) {
          continue;
        }
        const waitingOnWork = waitsOnOwnedWork(forkId);
        const awaitingOwnedAnswer = waitingOnWork && hasOwnedWorkAwaitingAnswer(forkId);
        // Only nudge when another turn can run and this turn is closing out an
        // answer, never while parking to wait on unfinished child agents or workflows.
        if (!awaitingOwnedAnswer) {
          if (compiledSchema !== null && !dispatchState.structuredOutputConsumed) {
            if (dispatchState.structuredOutputRetries >= maxStructuredRetries) {
              return await failStructuredOutputRetries();
            }
            if (hasNextTurn) {
              dispatchState.structuredOutputRetries += 1;
              pushUserNudge(STRUCTURED_OUTPUT_NUDGE_MESSAGE);
              continue;
            }
          }
          const answeringNow = !waitingOnWork || runsAsBackgroundAgent(forkId);
          if (hasNextTurn && answeringNow && expandReprompts < 1 && isTooShortForReturn(text)) {
            expandReprompts += 1;
            pushUserNudge(SHORT_RETURN_REPROMPT_MESSAGE);
            continue;
          }
        }
        if (waitingOnWork && (hasNextTurn || canGraceTurn)) {
          // Parked on owned work, two inputs can wake this loop: a child's
          // notification landing in the owner inventory, or a steer queued for
          // this fork (agent-view submit / an addressed message). At the
          // maxTurns boundary only an owned completion grants the single grace
          // turn, so steers stay queued instead of breaking the wait early.
          // Nothing wakes it when the run has no reason left to stay open: then it
          // ends here, and commands of its own that still run go to its caller.
          const wake = new AbortController();
          const wakeSignal =
            ctx.abortSignal !== undefined
              ? AbortSignal.any([ctx.abortSignal, wake.signal])
              : wake.signal;
          setTaskParked(forkId, true);
          if (!awaitingOwnedAnswer) answerParkedTask(forkId, presentAnswer(finalReport()));
          const run = { agentId: forkId, lastRequestAt, isHeld: () => waitsOnOwnedWork(forkId) };
          let released = false;
          try {
            const waits: Promise<unknown>[] = [
              emitQueue.waitForOwner(forkId, wakeSignal),
              waitForRunRelease(run, wakeSignal).then((outcome) => {
                released = outcome;
              }),
            ];
            if (hasNextTurn) waits.push(waitForAgentSteer(forkId, wakeSignal));
            await Promise.race(waits);
          } finally {
            wake.abort();
          }
          const isWoken =
            hasPendingOwnedNotification(forkId) ||
            (hasNextTurn && pendingAgentSteerCount(forkId) > 0);
          // A user stop settles the task before it aborts the run: its commands end with it.
          const isOver = released && !isWoken && ctx.abortSignal?.aborted !== true;
          const owesStructuredOutput =
            hasNextTurn && compiledSchema !== null && !dispatchState.structuredOutputConsumed;
          if (isOver && !owesStructuredOutput) {
            const commands = handOverCommands(forkId);
            if (commands.length > 0) pushUserNudge(handedOverCommandsMessage(commands));
            break;
          }
          setTaskParked(forkId, false);
          if (isOver) {
            dispatchState.structuredOutputRetries += 1;
            pushUserNudge(STRUCTURED_OUTPUT_NUDGE_MESSAGE);
          }
          continue;
        }
        break;
      }

      const contextRoom = contextRoomFor(fork, () => lastForkUsage, ctx);
      const declaredToolNames = new Set(declarations.map((declaration) => declaration.name));
      const dispatchOutcome = await dispatchForkToolCalls({
        toolCalls,
        ctx: {
          ...ctx,
          // The fork's tools read its own conversation, never the one that spawned it.
          parentMessages: fork,
          declaredToolNames,
          ...(contextRoom === undefined ? {} : { contextRoom }),
        },
        spec,
        forkId,
        name,
        allowSet,
        parentRef,
        compiledSchema,
        hookHandlers,
        state: dispatchState,
        emit,
        finish,
        appendSidechainRecord,
      });
      if (dispatchOutcome.kind === "finished") return dispatchOutcome.result;
      dispatchState = dispatchOutcome.state;
      fork.push({ role: "user", content: dispatchOutcome.results });
      // Foreground nested-task terminal publication is deliberately after the
      // Agent tool_result enters the parent sidechain. Detached completions do
      // not wait here; they route through the owner's FIFO inventory instead.
      dispatchOutcome.commitTaskCompletions();

      if (dispatchState.structuredOutputConsumed) break;
      if (
        compiledSchema !== null &&
        !dispatchState.structuredOutputConsumed &&
        dispatchState.structuredOutputRetries >= maxStructuredRetries
      ) {
        return await failStructuredOutputRetries();
      }
      if (dispatchState.degenerateToolCalls >= MAX_DEGENERATE_TOOL_CALLS) {
        appendSidechainRecord({
          type: "assistant_message",
          ts: nowIso(),
          content: DEGENERATE_TOOL_LOOP_MESSAGE,
          provider: ctx.provider,
          model: ctx.model,
        });
        return await finish(
          {
            kind: "fork_complete",
            forkId,
            output: DEGENERATE_TOOL_LOOP_MESSAGE,
            isError: true,
            ...parentRef,
          },
          { output: DEGENERATE_TOOL_LOOP_MESSAGE, isError: true },
        );
      }
    }

    const finalOutput = finalReport();
    const baseResult: SubagentResult = {
      output: finalOutput,
      isError: false,
      stopReason: lastTurnStopReason,
      outputTokens: lastTurnOutputTokens,
      durationMs: Date.now() - runStart,
    };
    const finalResult: SubagentResult =
      dispatchState.structuredValue !== undefined
        ? { ...baseResult, structured: dispatchState.structuredValue }
        : baseResult;
    return await finish(
      {
        kind: "fork_complete",
        forkId,
        output: finalOutput,
        isError: false,
        ...parentRef,
      },
      finalResult,
    );
  } finally {
    // Every ending stops the run's own commands. A background agent stays parked
    // while they run, so it gets here once they are done or its run fails or is
    // stopped; any other run gets here as soon as its answer is ready.
    killShellsForOwner(forkId);
    await waitForOwnerProcessGroups(forkId);
    clearDeferredAnnouncementsForScope(forkId);
    await fireSubagentStopHooks(
      subagentStopInput(ctx, { forkId, agentType: spec.agentId ?? name, messages: fork }),
    );
    releaseForkChain(ctx.sessionId, forkId, ctx.originalCwd ?? ctx.cwd);
  }
}
