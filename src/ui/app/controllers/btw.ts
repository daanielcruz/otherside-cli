import { askSideQuestion } from "@/engine/queue/runtime/side-question.ts";
import { type Session } from "@/engine/session/index.ts";
import { createRecordProviderUsage } from "@/engine/session/usage/record-provider-usage.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  answeredBtwHistory,
  clearBtwTurns,
  completeBtwTurn,
  setBtwTurnRetry,
  startBtwTurn,
} from "@/store/btw-store/index.ts";

const EMPTY_RESPONSE_ERROR = "No response received";
const THROWN_FALLBACK_ERROR = "Failed to get response";

interface PendingBtwRun {
  question: string;
  controller: AbortController;
  promise: Promise<void>;
}

export interface BtwControllerDeps {
  session: Session;
  currentRequestContext: () => RequestContext;
  /** The config in force — a directory move replaces it. */
  currentConfig: () => UserConfig;
  recordProviderUsage: ReturnType<typeof createRecordProviderUsage>;
}

export interface BtwController {
  runBtwTurn: (question: string) => Promise<void>;
  /** Aborts an in-flight answer; answered history stays for the session lifetime. */
  abortPending: () => void;
  /** Aborts an in-flight answer and empties the side-question store. */
  reset: () => void;
}

function errorMessageFromThrown(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : THROWN_FALLBACK_ERROR;
}

function errorMessageFromResult(error: string | undefined): string {
  const trimmed = error?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : EMPTY_RESPONSE_ERROR;
}

export function createBtwController(deps: BtwControllerDeps): BtwController {
  const { session, currentRequestContext, currentConfig, recordProviderUsage } = deps;
  let pendingRun: PendingBtwRun | null = null;
  let seq = 0;
  let generation = 0;

  const runBtwTurn = (question: string): Promise<void> => {
    const trimmed = question.trim();
    if (trimmed.length === 0) return Promise.resolve();

    if (
      pendingRun !== null &&
      pendingRun.question === trimmed &&
      !pendingRun.controller.signal.aborted
    ) {
      return pendingRun.promise;
    }

    pendingRun?.controller.abort();
    const controller = new AbortController();
    const runGeneration = generation;
    const forSessionId = session.id;
    const turn = startBtwTurn(trimmed);

    seq = (seq + 1) | 0;
    const syntheticSessionId = `${forSessionId}/side-question-${seq}`;
    const baseCtx = currentRequestContext();
    const ctx: RequestContext = {
      ...baseCtx,
      sessionId: syntheticSessionId,
      abortSignal: controller.signal,
    };
    const history = answeredBtwHistory();

    const promise = (async (): Promise<void> => {
      try {
        const result = await askSideQuestion({
          question: trimmed,
          ctx,
          parentSessionId: forSessionId,
          parentMessages: [...session.messages],
          config: currentConfig(),
          history,
          signal: controller.signal,
          syntheticSessionId,
          onRetry: (event) => {
            if (controller.signal.aborted || runGeneration !== generation) return;
            setBtwTurnRetry(turn.id, {
              attempt: event.attempt,
              maxAttempts: event.maxAttempts,
              retryAt: Date.now() + event.delayMs,
              reason: event.reason,
            });
          },
          onUsage: (usage) => {
            if (session.id !== forSessionId || runGeneration !== generation) return;
            recordProviderUsage(
              ctx.provider,
              ctx.model,
              usage.inputTokens,
              usage.outputTokens,
              0,
              0,
              0,
              {
                isSideQuestion: true,
              },
            );
          },
        });
        if (runGeneration !== generation) return;
        if (controller.signal.aborted || result.aborted) {
          completeBtwTurn(turn.id, {
            response: null,
            synthetic: false,
            status: "cancelled",
          });
          return;
        }
        if (result.response !== null) {
          completeBtwTurn(turn.id, {
            response: result.response,
            synthetic: result.synthetic,
            status: "answered",
          });
          return;
        }
        completeBtwTurn(turn.id, {
          response: null,
          synthetic: false,
          status: "error",
          error: errorMessageFromResult(result.error),
        });
      } catch (err) {
        if (runGeneration !== generation) return;
        if (controller.signal.aborted) {
          completeBtwTurn(turn.id, {
            response: null,
            synthetic: false,
            status: "cancelled",
          });
          return;
        }
        completeBtwTurn(turn.id, {
          response: null,
          synthetic: false,
          status: "error",
          error: errorMessageFromThrown(err),
        });
      } finally {
        if (pendingRun?.controller === controller) pendingRun = null;
      }
    })();

    pendingRun = { question: trimmed, controller, promise };
    return promise;
  };

  const abortPending = (): void => {
    pendingRun?.controller.abort();
    pendingRun = null;
  };

  const reset = (): void => {
    generation += 1;
    abortPending();
    clearBtwTurns();
  };

  return { runBtwTurn, abortPending, reset };
}
