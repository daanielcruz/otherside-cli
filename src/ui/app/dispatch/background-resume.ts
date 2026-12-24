import { emitQueue } from "@/engine/queue/emit.ts";
import { hasPendingMetaMessages } from "@/engine/queue/meta-messages.ts";
import { appendRecord, nowIso } from "@/engine/session/index.ts";
import { getQueueMessages } from "@/store/index.ts";
import { handleSlashRef, runSubmittedTurnRef } from "@/store/turn-run/index.ts";
import { compactTerminalRef } from "@/store/turn-status/index.ts";
import { showEscapedFailure } from "@/ui/app/dispatch/dismissible-error.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import { screeningFingerprint } from "@/ui/app/dispatch/prompt-screening.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";

export function createRequestBackgroundResume(
  deps: Pick<
    DispatchLoopDeps,
    | "agent"
    | "getBgTasksOpen"
    | "autoResumeDispatch"
    | "turnGuard"
    | "postTurnDrain"
    | "setTranscript"
    | "showDismissibleError"
  > & { broker: Pick<DispatchLoopDeps["broker"], "read"> },
): () => void {
  const {
    agent,
    autoResumeDispatch,
    turnGuard,
    postTurnDrain,
    setTranscript,
    showDismissibleError,
  } = deps;
  const requestBackgroundResume = (): void => {
    const canResume = (): boolean =>
      !turnGuard.active &&
      (getQueueMessages().length > 0 ||
        ((agent.injections.peek().length > 0 || hasPendingMetaMessages(agent.deps.session.id)) &&
          !compactTerminalRef.current) ||
        emitQueue.hasPendingAutoTurn(agent.deps.session.id));
    if (!canResume()) return;
    autoResumeDispatch.arm({
      onTimeout: () => {
        if (!canResume()) return;
        // Nobody awaits the wake, so what escapes it is shown rather than ending the process.
        if (getQueueMessages().length > 0) {
          showEscapedFailure(promoteContinuation(postTurnDrain()), showDismissibleError);
          return;
        }
        const reservation = turnGuard.reserve();
        if (!reservation) return;
        const resumed = runSubmittedTurnRef.current("", { reservation }).finally(() => {
          turnGuard.cancelReservation(reservation);
        });
        showEscapedFailure(resumed, showDismissibleError);
      },
    });
  };
  const promoteContinuation = createPromoteContinuation({
    session: agent.deps.session,
    turnGuard,
    currentConfig: () => agent.deps.config,
    readScreening: () => screeningFingerprint(agent.deps.config, deps.broker.read().permissionMode),
    setTranscript,
    handleSlash: (text, reservation, origin) => handleSlashRef.current(text, reservation, origin),
    runSubmittedTurn: (text, opts) => runSubmittedTurnRef.current(text, opts),
    requestBackgroundResume,
    showDismissibleError,
    acknowledgeCommand: (queueId, text) => {
      void appendRecord(agent.deps.session, {
        type: "injection_dequeued",
        ts: nowIso(),
        text,
        queueId,
      }).catch(() => {});
    },
  });
  return requestBackgroundResume;
}
