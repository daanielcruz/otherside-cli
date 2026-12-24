import { recordCodexRawReplayDiagnostic } from "@/devtools/codex-raw-stream.ts";
import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import {
  scheduledTaskFireRecord,
  scheduledTaskFireText,
} from "@/engine/background/cron/fire-record.ts";
import { beginLoopTick, settleLoopTick } from "@/engine/background/loop/dynamic.ts";
import {
  loopTickFireText,
  loopTickFolds,
  loopTickNoteBlocks,
  openLoopTick,
} from "@/engine/background/loop/tick.ts";
import { DECLINED_REQUEST_TEXT } from "@/engine/contract/defaults/withheld-refusals.ts";
import { recordTurnCacheUsage } from "@/engine/providers/_shared/cache.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  automaticCompactionAllowed,
  checkContextOverflow,
  forceCompactOnOverflow,
  maybeCompact,
  maybeMicroCompact,
} from "@/engine/queue/runtime/compact/orchestration.ts";
import {
  goalAfterTurn,
  goalHeardFromUser,
  goalPauseNotice,
} from "@/engine/queue/runtime/goal-after-turn.ts";
import {
  armGoalIdleCheckIn,
  cancelGoalIdleCheckIn,
  holdGoalCheck,
  releaseGoalCheck,
  sessionDeferringWork,
} from "@/engine/queue/runtime/goal-check-in.ts";
import { evaluateGoal } from "@/engine/queue/runtime/goal-evaluation.ts";
import { sessionHookInput } from "@/engine/queue/runtime/hook-input.ts";
import { flushOrphanToolUses } from "@/engine/queue/runtime/orphan-synth.ts";
import {
  collectRecallReminders,
  type MemoryRecallPrefetch,
} from "@/engine/queue/runtime/prefetch.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import {
  stopBlockCapReached,
  stopBlockCapText,
} from "@/engine/queue/runtime/stop-hook-classifier.ts";
import { setStopHookActiveTurn } from "@/engine/queue/runtime/stop-hook-rewake.ts";
import { turnNotice } from "@/engine/queue/runtime/turn-notice.ts";
import { getActiveGoal, noteGoalAtTurnStart, takeUnshownGoalPause } from "@/engine/queue/state.ts";
import { singleExchangeOverflow } from "@/engine/session/compact/single-exchange.ts";
import {
  CONVERSATION_ENDED_MESSAGE,
  conversationEnded,
} from "@/engine/session/conversation-end.ts";
import { appendRecord } from "@/engine/session/index.ts";
import { openPromptPosition } from "@/engine/session/prompt-position.ts";
import { addSessionOutputTokens } from "@/engine/session/usage/output-tokens.ts";
import { getAssembledTurn } from "@/engine/translator/index.ts";
import { takeInterruptedWait } from "@/engine/transport/_infra/classify/waiting.ts";
import type { StopFailureError } from "@/kernel/hooks/events.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import { type ContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { commitAssistantMessage } from "./assistant-commit.ts";
import { TurnAttempt } from "./attempt.ts";
import { beginTurnEpoch, isSuperseded } from "./epoch.ts";
import { loopErrorMeta } from "./loop-error-meta.ts";
import { compactDepsFor, deliverMetaMessages } from "./loop-support.ts";
import {
  fireStopPromptHooks,
  mergeUsageSnap,
  openProviderStream,
  turnStreamDeps,
} from "./stream.ts";
import { deliverNotificationRecords, dispatchTurnToolCalls } from "./tool-dispatch.ts";
import {
  requestFailed,
  requestFailureOf,
  type TurnEnding,
  thrownTurnEnding,
} from "./turn-ending.ts";
import { openTurnPrompt } from "./turn-opening.ts";
import type { TurnDirective, TurnLoopHost } from "./types.ts";

export type { TurnLoopHost } from "./types.ts";

const PER_TURN_CHAR_CAP = 200_000;
const OUTPUT_CONTINUATION_LIMIT = 3;

function unansweredReplyText(end: { finishReason?: string }): string {
  const reason = end.finishReason ? ` (finish reason ${end.finishReason})` : "";
  return `The service ended the reply without any output${reason}.`;
}

export async function* runTurn(
  host: TurnLoopHost,
  userInput: string | ContentBlock[],
  directive?: TurnDirective,
): AsyncIterable<AgentEvent> {
  const provider = providers.get(host.deps.broker.read().provider);
  let completed = false;
  try {
    const ending = yield* runTurnWithGoalCheck(host, userInput, directive);
    completed = ending?.reason === "completed" && host.deps.broker.read().provider === provider.id;
  } finally {
    provider.onTurnEnd?.({ completed });
  }
}

async function* runTurnWithGoalCheck(
  host: TurnLoopHost,
  userInput: string | ContentBlock[],
  directive?: TurnDirective,
): AsyncGenerator<AgentEvent, TurnEnding | undefined> {
  const session = host.deps.session;
  let ending: TurnEnding | undefined;
  try {
    if (conversationEnded(session)) {
      yield turnNotice(session, CONVERSATION_ENDED_MESSAGE, "notice");
      return undefined;
    }
    ending = yield* runTurnRounds(host, userInput, directive);
  } catch (err) {
    const { provider, model } = host.deps.broker.read();
    if (!conversationEnded(session)) {
      yield* goalAfterTurn(session, thrownTurnEnding(err, { provider, model }));
    }
    throw err;
  }
  if (conversationEnded(session) || ending === undefined) return undefined;
  yield* goalAfterTurn(session, ending);
  return ending;
}

/**
 * The turn's rounds. The ending says why they stopped; there is none when the
 * turn never started or a newer turn took over.
 */
async function* runTurnRounds(
  host: TurnLoopHost,
  userInput: string | ContentBlock[],
  directive?: TurnDirective,
): AsyncGenerator<AgentEvent, TurnEnding | undefined> {
  const turnEpoch = beginTurnEpoch(host);
  const isCancelled = (): boolean => host.cancelled || isSuperseded(host, turnEpoch);
  const cancelledEnding = (): TurnEnding | undefined =>
    isSuperseded(host, turnEpoch) ? undefined : { reason: "cancelled" };
  host.cancelled = false;
  host.currentTurnId = uuidv4();
  host.currentPromptPosition = openPromptPosition(
    host.deps.session.id,
    userInput.length > 0 ? "human" : "task_notification",
  );
  const controller = new AbortController();
  host.activeAbortController = controller;
  if (userInput.length > 0) goalHeardFromUser(host.deps.session.id);
  noteGoalAtTurnStart(host.deps.session.id);
  // A wait an earlier cancel left behind belongs to that turn, not this one.
  takeInterruptedWait(host.deps.session.id);
  let memoryRecall: MemoryRecallPrefetch | undefined;

  // The turn is active from here on, and every way out of it (a yield its
  // consumer stops at included) passes the finally that ends it.
  try {
    const turnStartDrain = emitQueue.setTurnActive(true, host.deps.session.id);
    const turnStartPushedMessages = turnStartDrain !== null && turnStartDrain.llmBlocks.length > 0;
    if (turnStartPushedMessages && turnStartDrain !== null) {
      const fires = turnStartDrain.scheduledFires ?? [];
      const loopFire = fires.find((fire) => fire.kind === "loop");
      // Read before this drain's own records land: only the previous tick's span decides a fold.
      const loopTick =
        loopFire === undefined ? null : openLoopTick(host.deps.session.records, loopFire.prompt);
      host.deps.session.messages.push({
        role: "user",
        content:
          loopTick === null
            ? turnStartDrain.llmBlocks
            : [...turnStartDrain.llmBlocks, ...loopTickNoteBlocks(loopTick.attachment)],
      });
      yield* deliverNotificationRecords(host, turnStartDrain.notifications);
      for (const fire of fires) {
        if (fire.kind === "task") {
          const record = scheduledTaskFireRecord(fire.prompt);
          appendRecord(host.deps.session, record).catch(() => {});
          yield {
            kind: "scheduled_task_fire",
            firedAt: record.ts,
            text: scheduledTaskFireText(new Date(record.ts)),
          };
        } else if (loopTick !== null) {
          beginLoopTick();
          appendRecord(host.deps.session, loopTick).catch(() => {});
          yield {
            kind: "loop_tick",
            firedAt: loopTick.ts,
            text: loopTickFireText(loopTick.attachment, new Date(loopTick.ts)),
            folds: loopTickFolds(loopTick.attachment),
          };
        }
      }
    }
    // A turn started by a stop-hook rewake runs its own Stop hooks with
    // STOP_HOOK_ACTIVE so a hook script can break the rewake loop.
    setStopHookActiveTurn(turnStartDrain?.stopHookActive === true);
    const opening = openTurnPrompt({
      host,
      userInput,
      directive,
      turnStartPushedMessages,
      abortSignal: controller.signal,
    });
    memoryRecall = opening.memoryRecall;
    // Meta messages a command queued after the last request follow the turn's opening.
    const deliveredMetaMessages = await deliverMetaMessages(host);
    if (!opening.proceed && !deliveredMetaMessages) return undefined;
    const turnState = opening.turnState;
    let workflowRequested = opening.workflowRequested;

    if (Number.isFinite(host.compactState.turnsSinceLast)) {
      host.compactState.turnsSinceLast += 1;
    }
    yield* maybeMicroCompact(compactDepsFor(host));
    yield* maybeCompact(compactDepsFor(host));

    let turn = 0;
    let stopBlockCount = 0;
    // An unmet goal, a goal check-in and a blocking Stop hook share one count:
    // each keeps the turn from ending, and past the cap the turn ends with a
    // warning. The rounds a block opens tell their Stop hooks so, which lets a
    // hook allow the turn to end.
    const holdTurnOpen = function* (): Generator<AgentEvent, boolean> {
      stopBlockCount += 1;
      if (stopBlockCapReached(stopBlockCount)) {
        yield turnNotice(host.deps.session, stopBlockCapText(stopBlockCount), "warning");
        return false;
      }
      setStopHookActiveTurn(true);
      return true;
    };
    let retriedEmptyReply = false;
    let maxOutputTokensRecoveryCount = 0;
    let hasRetriedMalformedToolUse = false;
    const resetProgressGuards = (): void => {
      stopBlockCount = 0;
      retriedEmptyReply = false;
      maxOutputTokensRecoveryCount = 0;
      hasRetriedMalformedToolUse = false;
    };
    // A reply that ends, before and after its goal and Stop checks, takes in the
    // notifications that arrived meanwhile and goes on to answer them. Input the
    // user queued is not taken in here: it reaches a running
    // turn only after a round of tool results, and otherwise opens the next turn.
    const drainPendingNotifications = async function* (): AsyncGenerator<AgentEvent, boolean> {
      const drain = emitQueue.drainForBoundary("mid_turn", host.deps.session.id);
      if (drain.llmBlocks.length === 0) return false;
      // Answering notifications after a finished reply is a turn of its own.
      workflowRequested = false;
      host.currentPromptPosition = openPromptPosition(host.deps.session.id, "task_notification");
      host.deps.session.messages.push({ role: "user", content: drain.llmBlocks });
      yield* deliverNotificationRecords(host, drain.notifications);
      resetProgressGuards();
      return true;
    };
    // A request the server refuses for a full context compacts and goes out
    // again once; a second refusal in a row reaches the user.
    let compactedAfterRefusal = false;
    let openingChangesChecked = false;
    while (true) {
      if (isCancelled()) return cancelledEnding();
      if (turn > 0) {
        yield* maybeMicroCompact(compactDepsFor(host));
        yield* maybeCompact(compactDepsFor(host));
        // Injections and meta messages queued WHILE the turn runs (a /cd notice,
        // a /goal directive) enter at the next continuation boundary, so the
        // running turn reads them instead of waiting for the next turn start.
        const midTurnInjections = host.injections.drain();
        if (midTurnInjections.length > 0) {
          const midTurnBlocks: ContentBlock[] = [
            { type: "text", text: midTurnInjections.join("\n\n") },
          ];
          host.deps.session.messages.push({ role: "user", content: midTurnBlocks });
        }
        await deliverMetaMessages(host);
      }
      if (isCancelled()) return cancelledEnding();
      const overflowGuard = checkContextOverflow(compactDepsFor(host));
      if (overflowGuard) {
        const guidance = singleExchangeOverflow(host.deps.session.messages, "");
        if (guidance !== null) {
          const meta = loopErrorMeta({
            message: guidance,
            provider: turnState.provider,
            model: turnState.model,
            attempt: turn,
            failure: "context_full",
          });
          yield { kind: "error", error: guidance, meta: { ...meta, displayText: guidance } };
          return requestFailed("context_full");
        }
        const emitOverflowError = function* (message: string): Generator<AgentEvent> {
          const overflowMeta = loopErrorMeta({
            message,
            provider: turnState.provider,
            model: turnState.model,
            attempt: turn,
          });
          yield { kind: "error", error: message, meta: overflowMeta };
        };
        if (overflowGuard.kind === "prefix") {
          yield* emitOverflowError(overflowGuard.message);
          return { reason: "context_full" };
        }
        yield* forceCompactOnOverflow(compactDepsFor(host));
        if (isCancelled()) return cancelledEnding();
        const stillOverflowing = checkContextOverflow(compactDepsFor(host));
        if (stillOverflowing) {
          yield* emitOverflowError(stillOverflowing.message);
          return { reason: "context_full" };
        }
      }
      turn += 1;
      yield { kind: "turn_start", turn };

      const attempt = new TurnAttempt();
      let errorEmittedThisTurn = false;
      let requestFailure: RequestFailure = "unclassified";
      let heldContextRefusal: Extract<AgentEvent, { kind: "error" }> | undefined;
      // The error text stands in for the reply the failed request never produced.
      const fireStopFailure = (errorDetails: string, error: StopFailureError = "unknown") =>
        fireConfiguredHooks(host.deps.config, "stopFailure", {
          kind: "stopFailure",
          ctx: {
            ...sessionHookInput(host.deps.session),
            error,
            errorDetails,
            ...(errorDetails.trim() ? { lastAssistantMessage: errorDetails.trim() } : {}),
          },
        });
      recordCodexRawReplayDiagnostic({
        event: "turn_stream_open",
        sessionId: host.deps.session.id,
        turn,
      });
      try {
        const checkOpeningChanges = opening.hasUserInput && !openingChangesChecked;
        openingChangesChecked = true;
        const stream = {
          ...turnStreamDeps(host),
          workflowRequested,
          ...(checkOpeningChanges ? { checkOpeningChanges: true } : {}),
        };
        for await (const ev of openProviderStream(stream, controller.signal)) {
          if (isCancelled()) return cancelledEnding();
          if (
            ev.kind === "error" &&
            !compactedAfterRefusal &&
            requestFailureOf(ev.meta) === "context_full" &&
            automaticCompactionAllowed(host.deps.config)
          ) {
            const assembled = getAssembledTurn(host.deps.session.id);
            const conversation = assembled
              ? providers
                  .get(turnState.provider)
                  .composeMessages(
                    assembled.harness,
                    host.deps.session.messages,
                    makeRequestContext(
                      host.deps,
                      host.currentTurnId ?? undefined,
                      host.currentPromptPosition,
                    ),
                  )
                  .filter((message, index) => index > 0 || message.role !== "system")
              : host.deps.session.messages;
            const guidance = singleExchangeOverflow(conversation, ev.meta?.rawDetail ?? ev.error);
            if (guidance !== null) {
              yield {
                ...ev,
                error: guidance,
                ...(ev.meta
                  ? { meta: { ...ev.meta, summary: guidance, displayText: guidance } }
                  : {}),
              };
              await fireStopFailure(guidance);
              return requestFailed("context_full");
            }
            heldContextRefusal = ev;
            continue;
          }
          yield ev;
          if (ev.kind === "text_delta") {
            attempt.addTextDelta(ev);
            if (!attempt.charCapTripped && attempt.text.length > PER_TURN_CHAR_CAP) {
              attempt.charCapTripped = true;
              // Abort this turn's own controller directly, not whatever host
              // .activeAbortController currently points at — a zombie (superseded)
              // turn crossing the cap must not abort a newer turn's or a compact's
              // controller (see the epoch comment above).
              controller.abort("char-cap");
              const charCapMsg = `runaway turn aborted: assistant text exceeded ${PER_TURN_CHAR_CAP} chars in a single turn`;
              const charCapMeta = loopErrorMeta({
                message: charCapMsg,
                provider: turnState.provider,
                model: turnState.model,
                attempt: turn,
              });
              yield { kind: "error", error: charCapMsg, meta: charCapMeta };
              break;
            }
          } else if (ev.kind === "text_phase") {
            attempt.setTextPhase(ev.itemId, ev.phase);
          } else if (ev.kind === "thinking_delta") {
            attempt.thinking += ev.text;
          } else if (ev.kind === "thinking_signature") {
            attempt.thinkingSignature = ev.signature;
          } else if (ev.kind === "tool_call_complete") {
            if (ev.serverHandled && ev.serverResult) {
              attempt.hostedTools.push({
                id: ev.id,
                name: ev.name,
                input: ev.input,
                result: ev.serverResult,
              });
              yield { kind: "tool_dispatch_start", id: ev.id, name: ev.name, input: ev.input };
              yield {
                kind: "tool_dispatch_complete",
                id: ev.id,
                name: ev.name,
                ...ev.serverResult,
              };
            } else if (!ev.serverHandled) {
              attempt.toolCalls.push({ id: ev.id, name: ev.name, input: ev.input });
              recordCodexRawReplayDiagnostic({
                event: "turn_tool_call_complete",
                toolCallId: ev.id,
                toolName: ev.name,
                sessionId: host.deps.session.id,
              });
            }
          } else if (ev.kind === "message_stop") {
            attempt.stopReason = ev.stop_reason;
            if (ev.refusal !== undefined) attempt.refusalExplanation = ev.refusal;
            attempt.unconfirmedEnd = ev.unconfirmedEnd;
            recordCodexRawReplayDiagnostic({
              event: "turn_message_stop",
              stopReason: attempt.stopReason,
              toolCalls: attempt.toolCallRefs(),
              sessionId: host.deps.session.id,
            });
          } else if (ev.kind === "usage") {
            attempt.usage = mergeUsageSnap(attempt.usage, ev);
          } else if (ev.kind === "error") {
            errorEmittedThisTurn = true;
            attempt.providerError = ev.error;
            requestFailure = requestFailureOf(ev.meta);
          } else if (ev.kind === "retry_status") {
            recordCodexRawReplayDiagnostic({
              event: "turn_retry_status",
              sessionId: host.deps.session.id,
              turn,
              attempt: ev.attempt,
              reason: ev.reason,
            });
          } else if (ev.kind === "quota_exhausted") {
            commitAssistantMessage(host.deps, attempt);
            host.cancel();
            return requestFailed(
              ev.meta?.providerContext?.failure ??
                (ev.reason === "rate_limited" ? "rate_limited" : "usage_limit"),
            );
          } else if (ev.kind === "message_start") {
            if (ev.id !== undefined) attempt.messageId = ev.id;
            if (ev.requestId !== undefined) attempt.requestId = ev.requestId;
            if (ev.provider !== undefined) {
              attempt.producedProvider = ev.provider;
              attempt.producedAccount =
                ev.account ??
                producedAccount(
                  { sessionId: host.deps.session.id, cwd: host.deps.session.storageCwd },
                  ev.provider,
                );
            }
            if (ev.model !== undefined) attempt.producedModel = ev.model;
          } else if (ev.kind === "stream_reset") {
            // Partial-content re-send: the provider re-streams this turn from
            // scratch, so discard everything this attempt collected — otherwise
            // the committed wire message doubles its text and carries orphaned
            // tool_use blocks (no matching tool_result) that poison later requests.
            attempt.restart();
          }
        }
      } catch (streamError) {
        const errorDetails =
          streamError instanceof Error ? streamError.message : String(streamError);
        recordCodexRawReplayDiagnostic({
          event: "turn_stream_error",
          sessionId: host.deps.session.id,
          turn,
          error: errorDetails,
          toolCalls: attempt.toolCallRefs(),
        });
        await fireStopFailure(errorDetails);
        throw streamError;
      }
      if (heldContextRefusal !== undefined) {
        compactedAfterRefusal = true;
        yield { kind: "turn_end", turn, stopReason: attempt.stopReason };
        const compacted = yield* forceCompactOnOverflow(compactDepsFor(host));
        if (isCancelled()) return cancelledEnding();
        if (compacted) continue;
        yield heldContextRefusal;
        await fireStopFailure(heldContextRefusal.error);
        return requestFailed("context_full");
      }
      compactedAfterRefusal = false;
      if (attempt.providerError !== undefined) await fireStopFailure(attempt.providerError);
      recordCodexRawReplayDiagnostic({
        event: "turn_stream_closed",
        sessionId: host.deps.session.id,
        turn,
        stopReason: attempt.stopReason,
        toolCalls: attempt.toolCallRefs(),
        textBytes: Buffer.byteLength(attempt.text, "utf8"),
        errorEmittedThisTurn,
      });

      // A refusal turn carries no usable content; never commit it so it cannot
      // re-send to the model on the next user message (live or after resume).
      if (attempt.stopReason !== "refusal") {
        commitAssistantMessage(host.deps, attempt);
      }

      if (attempt.usage) {
        addSessionOutputTokens(host.deps.session.id, attempt.usage.outputTokens);
        const ctxState = host.deps.broker.read();
        recordTurnCacheUsage(
          ctxState.provider,
          attempt.usage.cacheCreationInputTokens,
          attempt.usage.cacheReadInputTokens,
        );
      }

      yield { kind: "turn_end", turn, stopReason: attempt.stopReason };

      if (attempt.charCapTripped) {
        flushOrphanToolUses(host.deps, attempt.toolCalls, "char-cap aborted turn");
        return { reason: "model_failed" };
      }

      // Refusals are terminal; resending the same request cannot recover them.
      // The turn ends as a failed request, so StopFailure hooks run instead of Stop.
      if (attempt.stopReason === "refusal") {
        const refusalMsg =
          attempt.refusalExplanation && attempt.refusalExplanation.trim().length > 0
            ? attempt.refusalExplanation
            : DECLINED_REQUEST_TEXT;
        const refusalMeta = loopErrorMeta({
          message: refusalMsg,
          provider: turnState.provider,
          model: turnState.model,
          attempt: turn,
          failure: "rejected",
        });
        yield {
          kind: "error",
          error: refusalMsg,
          meta: {
            ...refusalMeta,
            errorClass: "loop-halt",
            title: "Request refused",
            retryable: false,
            actions: [{ id: "cancel", label: "Cancel" }],
          },
        };
        await fireStopFailure(refusalMsg, "invalid_request");
        return requestFailed("rejected");
      }

      if (attempt.stopReason === "tool_calls" && attempt.toolCalls.length === 0) {
        if (!hasRetriedMalformedToolUse) {
          hasRetriedMalformedToolUse = true;
          const msgs = host.deps.session.messages;
          if (msgs[msgs.length - 1]?.role === "assistant") msgs.pop();
          host.deps.session.messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: "The previous response failed to produce a valid tool call. Please retry the tool call now.",
              },
            ],
          });
          yield { kind: "silent_turn_end_recovery", turn, iteration: 1 };
          continue;
        } else {
          const toolParseMsg = "The model's tool call could not be parsed (retry also failed).";
          const toolParseMeta = loopErrorMeta({
            message: toolParseMsg,
            provider: turnState.provider,
            model: turnState.model,
            attempt: turn,
          });
          yield { kind: "error", error: toolParseMsg, meta: toolParseMeta };
          return { reason: "tool_call_unreadable" };
        }
      }

      if (attempt.stopReason === "length") {
        if (maxOutputTokensRecoveryCount < OUTPUT_CONTINUATION_LIMIT) {
          maxOutputTokensRecoveryCount += 1;
          host.deps.session.messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: "Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.",
              },
            ],
          });
          yield {
            kind: "silent_turn_end_recovery",
            turn,
            iteration: maxOutputTokensRecoveryCount,
          };
          continue;
        }
        const outputLimitMsg = `Output token limit reached after ${OUTPUT_CONTINUATION_LIMIT} continuation attempts. Split the remaining work into smaller steps.`;
        const meta = loopErrorMeta({
          message: outputLimitMsg,
          provider: turnState.provider,
          model: turnState.model,
          attempt: turn,
        });
        yield { kind: "error", error: outputLimitMsg, meta };
        await fireStopFailure(outputLimitMsg);
        return { reason: "output_limit" };
      }

      if (attempt.stopReason !== "tool_calls" || attempt.toolCalls.length === 0) {
        if (isCancelled() || controller.signal.aborted) return cancelledEnding();
        if (errorEmittedThisTurn) return requestFailed(requestFailure);
        if (yield* drainPendingNotifications()) continue;
        if (attempt.producedNothing() && !retriedEmptyReply) {
          retriedEmptyReply = true;
          host.deps.session.messages.push({
            role: "user",
            content: [
              {
                type: "text",
                text: "Your last response was empty. Please continue working on the task, or explicitly explain why you cannot.",
              },
            ],
          });
          yield { kind: "silent_turn_end_recovery", turn, iteration: 1 };
          continue;
        }
        // An empty reply the service never said was finished is a failed request, not an answer.
        if (attempt.producedNothing() && attempt.unconfirmedEnd !== undefined) {
          const emptyEndMsg = unansweredReplyText(attempt.unconfirmedEnd);
          const meta = loopErrorMeta({
            message: emptyEndMsg,
            provider: turnState.provider,
            model: turnState.model,
            attempt: turn,
          });
          yield { kind: "error", error: emptyEndMsg, meta };
          await fireStopFailure(emptyEndMsg);
          return { reason: "model_failed" };
        }
        const sessionId = host.deps.session.id;
        cancelGoalIdleCheckIn(sessionId);
        const preEvalGoal = getActiveGoal(sessionId);
        const deferringWork = preEvalGoal ? sessionDeferringWork(sessionId) : [];
        let checkIn: string | undefined;
        if (preEvalGoal && deferringWork.length > 0) {
          checkIn = holdGoalCheck(sessionId, preEvalGoal, deferringWork, Date.now());
        } else if (preEvalGoal?.deferral !== undefined) {
          releaseGoalCheck(sessionId);
        }
        if (isCancelled() || controller.signal.aborted) return cancelledEnding();
        const goalResult =
          deferringWork.length > 0
            ? undefined
            : yield* evaluateGoal({
                session: host.deps.session,
                config: host.deps.config,
                ctx: makeRequestContext(
                  host.deps,
                  host.currentTurnId ?? undefined,
                  host.currentPromptPosition,
                ),
                cancelled: () => isCancelled(),
                ...(controller.signal ? { abortSignal: controller.signal } : {}),
              });
        const stopHookOutcome = yield* fireStopPromptHooks(turnStreamDeps(host), controller.signal);
        if (stopHookOutcome === "stop") return { reason: "hook_stopped" };
        if (isCancelled() || controller.signal.aborted) return cancelledEnding();
        if (yield* drainPendingNotifications()) continue;
        const stopHookBlocked = stopHookOutcome === "block";
        const goalUnmet = goalResult?.outcome === "not_met" && goalResult.paused !== true;
        const stopBlocked =
          (goalUnmet || stopHookBlocked || checkIn !== undefined) &&
          !isCancelled() &&
          !controller.signal.aborted;
        if (stopBlocked && (yield* holdTurnOpen())) {
          if (checkIn !== undefined) {
            host.deps.session.messages.push({
              role: "user",
              content: [{ type: "text", text: checkIn }],
            });
          }
          const goal = getActiveGoal(sessionId);
          if (goalUnmet && goal) {
            yield {
              kind: "goal_continue",
              condition: goal.condition,
              iteration: goal.iterations,
            };
          }
          continue;
        }
        if (isCancelled() || controller.signal.aborted) return cancelledEnding();
        if (deferringWork.length > 0) {
          if (getRuntimeKind() === "interactive") armGoalIdleCheckIn(sessionId, Date.now());
          return { reason: "completed", goalCheck: "deferred" };
        }
        yield* maybeCompact(compactDepsFor(host));
        return goalResult === undefined
          ? { reason: "completed" }
          : { reason: "completed", goalCheck: goalResult.outcome };
      }

      const assembled = getAssembledTurn(host.deps.session.id);
      const ctx: RequestContext = {
        ...makeRequestContext(
          host.deps,
          host.currentTurnId ?? undefined,
          host.currentPromptPosition,
        ),
        ...(assembled
          ? { declaredToolNames: new Set(assembled.tools.map((tool) => tool.name)) }
          : {}),
      };
      const dispatchStatus = yield* dispatchTurnToolCalls({
        host,
        controller,
        toolCalls: attempt.toolCalls,
        ctx,
        cancelled: isCancelled,
      });
      // A rejected tool or a quota stop inside a tool ends the turn like a cancel.
      if (dispatchStatus === "stop") return cancelledEnding();
      const pauseReason = takeUnshownGoalPause(host.deps.session.id);
      if (pauseReason !== undefined) {
        yield turnNotice(host.deps.session, goalPauseNotice(pauseReason), "notice");
      }
      resetProgressGuards();
      if (!isCancelled() && !controller.signal.aborted) {
        for (const text of await collectRecallReminders(memoryRecall)) {
          host.deps.session.messages.push({
            role: "user",
            content: [{ type: "text", text }],
          });
        }
      }
      if (isCancelled()) return cancelledEnding();
    }
  } catch (err) {
    if (isCancelled()) return cancelledEnding();
    throw err;
  } finally {
    memoryRecall?.abort();
    // A superseded (zombie) invocation must not flip turn-active state back off
    // out from under the turn that superseded it — see the epoch comment above.
    if (!isSuperseded(host, turnEpoch)) {
      emitQueue.setTurnActive(false);
      setStopHookActiveTurn(false);
      settleLoopTick();
    }
    if (host.activeAbortController === controller) host.activeAbortController = null;
  }
}
