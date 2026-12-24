import { agentMessageEntry } from "@/engine/agents/agent-message.ts";
import { goalVerdictEntry } from "@/engine/queue/runtime/goal-verdict.ts";
import type { Session } from "@/engine/session/index.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import type { AgentMessage } from "@/kernel/std/types/agent-message.ts";
import type { TurnNoticeLevel } from "@/kernel/std/types/events.ts";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";

interface GoalEventDeps {
  session: Session;
  setTranscript: (value: TranscriptWrite) => void;
  turnHadVisibleOutputRef: { current: boolean };
  /** Settles the reply still streaming, so a row lands after the text it follows. */
  settleLiveReply: () => Promise<void>;
}

/**
 * Goal, turn-ending, delivered-message and loaded-instruction rows. Each event's
 * own attachment record replays the same row after resume.
 */
export function createGoalEventHandlers(deps: GoalEventDeps): {
  goal_eval_start: () => Promise<void>;
  goal_verdict: (ev: GoalVerdict) => Promise<void>;
  turn_notice: (ev: { text: string; level: TurnNoticeLevel }) => Promise<void>;
  notification_delivered: (ev: { summary: string }) => Promise<void>;
  agent_message_delivered: (ev: AgentMessage) => Promise<void>;
  instructions_loaded: (ev: { displayPath: string }) => Promise<void>;
} {
  const { session, setTranscript, turnHadVisibleOutputRef, settleLiveReply } = deps;
  const append = async (entry: TranscriptEntry): Promise<void> => {
    await settleLiveReply();
    setTranscript((t) => [...t, entry]);
  };
  return {
    // The reply that ended the turn is what the check judges: its record lands first.
    goal_eval_start: settleLiveReply,
    goal_verdict: async (ev) => {
      if (ev.outcome !== "met") turnHadVisibleOutputRef.current = true;
      const { outcome, condition, iteration, reason, durationMs, tokens } = ev;
      const verdict: GoalVerdict = {
        outcome,
        condition,
        iteration,
        ...(reason !== undefined ? { reason } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(tokens !== undefined ? { tokens } : {}),
      };
      await append(goalVerdictEntry(`goal_${outcome}_${session.eventSeq}_${iteration}`, verdict));
    },
    turn_notice: async (ev) => {
      turnHadVisibleOutputRef.current = true;
      await append({
        id: `turn_notice_${session.eventSeq}_${Date.now()}`,
        kind: "system",
        text: ev.text,
        level: ev.level,
      });
    },
    notification_delivered: async (ev) => {
      await append({
        id: `notice_${session.eventSeq}_${Date.now()}`,
        kind: "task_notice",
        text: ev.summary,
        isError: false,
      });
    },
    agent_message_delivered: async (ev) => {
      await append(
        agentMessageEntry(`agent_message_${session.eventSeq}_${Date.now()}`, {
          addressing: ev.addressing,
          body: ev.body,
        }),
      );
    },
    instructions_loaded: async (ev) => {
      await append({
        id: `instructions_${session.eventSeq}_${Date.now()}_${ev.displayPath}`,
        kind: "instructions_loaded",
        text: ev.displayPath,
      });
    },
  };
}
