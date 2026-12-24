import { stopWindowTask } from "@/engine/computer-use/mission.ts";
import { appendRecord, nowIso, type Session } from "@/engine/session/index.ts";
import { ApprovalNotice, type ApprovalNoticeClock } from "@/engine/voice/approval-notice.ts";
import { WORK_OUTLIVED, type WorkDelegate } from "@/engine/voice/conversation/contract.ts";
import { OpenRequests } from "@/engine/voice/open-requests.ts";
import {
  queueSpokenTurnReminder,
  spokenBlocks,
  waitingForDecisionNotice,
  withdrawSpokenTurnReminder,
} from "@/engine/voice/spoken-work.ts";
import {
  isAwaitingDecision,
  subscribeAwaitingDecision,
} from "@/kernel/channels/awaiting-decision.ts";
import {
  peek as peekPermission,
  subscribe as subscribePermissions,
} from "@/kernel/channels/permission.ts";
import { getQueueMessages, type QueuedMessage, queueActions } from "@/store/queue-store/index.ts";
import {
  cancelTurnRef,
  requestBackgroundResumeRef,
  runningRef,
  type SubmitPrompt,
  submitPromptRef,
} from "@/store/turn-run/index.ts";
import { queuedEntryWithdrawal } from "@/ui/app/drain/queue.ts";

const READ_POLL_MS = 100;

export const STOPPED_OTHERS_WORK_NOTICE =
  "That stop has also ended the other work in the session, which the user's words had entered. That work isn't finished.";

export interface SessionDelegateDeps {
  session: Session;
  submit?: SubmitPrompt;
  /** Whether the session can take a new turn now. */
  isIdle?: () => boolean;
  /** Whether a turn of the session runs now. */
  isRunning?: () => boolean;
  /** Stops the turn that is running. */
  stop?: () => void;
  /** Stops a running Computer Use task owned by the session. */
  stopWindow?: () => void;
  /** Wakes post-turn queue promotion if the session became idle right before enqueue. */
  wake?: () => void;
  /** The clock that paces the spoken approval notice. */
  approvalNoticeClock?: ApprovalNoticeClock;
}

function sessionIsIdle(): boolean {
  return !runningRef.current && getQueueMessages().length === 0;
}

/**
 * Runs each request the voice model hands over as an ordinary user turn of the session when idle,
 * or puts it on the session's input queue to join a running turn at the next gap between tool
 * rounds (or open its own spoken turn if that turn ends first). A permission is answered on
 * screen; the voice model is only told that one is waiting, paced by `ApprovalNotice`, and of a
 * question as soon as it opens.
 * Withdrawing a queued request takes it off the queue without interrupting any running turn;
 * withdrawing one already inside a turn stops that turn.
 */
export function createSessionDelegate(deps: SessionDelegateDeps): WorkDelegate {
  const isIdle = deps.isIdle ?? sessionIsIdle;
  const isRunning = deps.isRunning ?? (() => runningRef.current);
  const submit = deps.submit ?? ((prompt) => submitPromptRef.current(prompt));
  const wake = deps.wake ?? (() => requestBackgroundResumeRef.current());
  const { session } = deps;
  const requests = new OpenRequests(session.records.length);
  const approvalNotice = new ApprovalNotice(
    () => requests.tellOldestSent(waitingForDecisionNotice()),
    deps.approvalNoticeClock,
  );
  let stopWatchingApprovals: (() => void) | null = null;
  let reading: ReturnType<typeof setInterval> | null = null;
  let open = 0;
  let opening = false;

  const turnRunning = (): boolean => isRunning() || opening;
  const read = (): void => requests.read(session.records, turnRunning());
  const approvalChanged = (): void => approvalNotice.update(peekPermission() !== null);
  /** A decision whose notice is not paced: a question rather than a permission. */
  const awaitsDecisionToldAtOnce = (): boolean => isAwaitingDecision() && peekPermission() === null;
  const follow = (): void => {
    open += 1;
    reading ??= setInterval(read, READ_POLL_MS);
    if (stopWatchingApprovals !== null) return;
    stopWatchingApprovals = subscribePermissions(approvalChanged);
    approvalChanged();
  };
  const unfollow = (): void => {
    open -= 1;
    if (open > 0) return;
    stopWatchingApprovals?.();
    stopWatchingApprovals = null;
    approvalNotice.update(false);
    if (reading === null) return;
    clearInterval(reading);
    reading = null;
  };

  return {
    run(request, reply, cancel) {
      const settled = requests.hand(request, reply);
      follow();
      const stopWatching = subscribeAwaitingDecision(() => {
        if (awaitsDecisionToldAtOnce() && requests.sent(request.id)) {
          requests.tell(request.id, waitingForDecisionNotice());
        }
      });
      let queuedEntry: QueuedMessage | null = null;
      let joinedRunningTurn = false;
      let wentIntoOthersWork = false;
      let interrupted = false;

      const withdrawQueued = (): boolean => {
        if (queuedEntry === null) return false;
        const entry = queuedEntry;
        if (!queueActions.removeSelection([entry.id])) return false;
        queuedEntry = null;
        void appendRecord(session, queuedEntryWithdrawal(entry)).catch(() => {});
        return true;
      };

      const enqueueSpoken = (): void => {
        if (cancel.aborted) return;
        const runningNow = turnRunning();
        read();
        const othersWork = runningNow && !requests.hasActiveRequest(request.id);
        joinedRunningTurn = runningNow;
        wentIntoOthersWork = othersWork;
        const queueId = `q_voice_${crypto.randomUUID()}`;
        const speech = spokenBlocks(request).blocks;
        const entry: QueuedMessage = {
          id: queueId,
          text: request.text,
          expanded: request.text,
          blocks: [{ type: "text", text: request.text }],
          origin: "voice",
          spoken: {
            requestId: request.id,
            callerMayNotKnow: true,
            ...(speech ? { blocks: speech } : {}),
            prepareAtRest: () => {
              queuedEntry = null;
              joinedRunningTurn = false;
              wentIntoOthersWork = false;
              requests.turnEnded(session.records);
              requests.submitted(request.id);
              queueSpokenTurnReminder(session.id);
            },
            abortAtRest: () => {
              withdrawSpokenTurnReminder(session.id);
            },
            onDelivered: () => {
              queuedEntry = null;
              requests.read(session.records, true);
            },
            onPromotedTurnEnd: () => {
              requests.turnEnded(session.records);
            },
            onWithdrawn: () => {
              queuedEntry = null;
              requests.withdraw(request.id);
            },
          },
        };
        queuedEntry = entry;
        requests.queued(request.id, queueId);
        if (othersWork) requests.noteJoinedOthersWork(request.id);
        queueActions.push(entry);
        session.append("queued_input", { text: request.text });
        void appendRecord(session, {
          type: "injection_queued",
          ts: nowIso(),
          text: request.text,
          source: "user",
          queueId,
          originalText: request.text,
        }).catch(() => {});
        wake();
      };

      const cancelled = (): void => {
        if (cancel.reason === WORK_OUTLIVED) {
          withdrawQueued();
          requests.outlive(request.id);
          return;
        }
        read();
        if (withdrawQueued()) {
          requests.withdraw(request.id);
          return;
        }
        if (requests.inTurn(request.id) && !interrupted) {
          interrupted = true;
          (deps.stop ?? cancelTurnRef.current)();
          if (joinedRunningTurn || wentIntoOthersWork) {
            requests.tell(request.id, STOPPED_OTHERS_WORK_NOTICE);
          }
        } else if (requests.inWindow(request.id) && !interrupted) {
          interrupted = true;
          (deps.stopWindow ?? (() => stopWindowTask(session.id)))();
        }
        requests.withdraw(request.id);
      };
      cancel.addEventListener("abort", cancelled, { once: true });
      if (cancel.aborted) {
        cancelled();
        return settled.finally(() => {
          stopWatching();
          unfollow();
        });
      }

      const start = async (): Promise<void> => {
        if (cancel.aborted) return;
        if (opening || !isIdle()) {
          enqueueSpoken();
          return;
        }
        opening = true;
        let deferred = false;
        try {
          requests.turnEnded(session.records);
          requests.submitted(request.id);
          queueSpokenTurnReminder(session.id);
          await submit({
            text: request.text,
            enqueue: () => {
              deferred = true;
            },
            turnOptions: { fromVoice: true, ...spokenBlocks(request) },
          });
        } finally {
          opening = false;
        }
        if (!deferred) {
          requests.turnEnded(session.records);
          return;
        }
        withdrawSpokenTurnReminder(session.id);
        if (!cancel.aborted) enqueueSpoken();
      };

      const closed = start().then(
        () => settled,
        (error: unknown) => {
          withdrawQueued();
          requests.outlive(request.id);
          throw error;
        },
      );
      return closed.finally(() => {
        stopWatching();
        cancel.removeEventListener("abort", cancelled);
        unfollow();
      });
    },
  };
}
