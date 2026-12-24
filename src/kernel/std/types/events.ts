import type { AgentMessage } from "@/kernel/std/types/agent-message.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ErrorMeta, RequestFailure } from "@/kernel/std/types/error-meta.ts";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";
import type {
  AssistantPhase,
  ContentBlock,
  HostedToolCompletion,
  MessageUsageSnapshot,
  ToolResultContentBlock,
  ToolResultMeta,
} from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { QuotaAccount } from "@/kernel/std/types/quota-account.ts";

/** How far along a tool says it is out of a total, in its own words; may be empty. */
export interface ToolProgressMeter {
  message: string;
  ratio: number;
}

export type ToolProgress =
  | { kind: "search_count"; filesScanned: number; matched: number; preview?: string }
  | { kind: "backgrounded"; taskId: string; reason: string }
  | { kind: "queued"; reason: string }
  | { kind: "text"; text: string; meter?: ToolProgressMeter };

export type ToolProgressSink = (progress: ToolProgress) => void;

export type ProviderEvent =
  | {
      kind: "message_start";
      id?: string;
      requestId?: string;
      provider?: ProviderId;
      model?: string;
      /** The account of the sign-in the request was built for; replies are stamped with it. */
      account?: string;
    }
  | ({
      kind: "usage";
      // Counts by lifetime are already included in cacheCreationInputTokens.
      cacheCreation5mInputTokens?: number;
      cacheCreation1hInputTokens?: number;
    } & Partial<MessageUsageSnapshot>)
  /** The plan usage a reply reported; `account` signed the request it answers. */
  | { kind: "usage_limits"; provider: ProviderId; usage: unknown; account: QuotaAccount }
  | { kind: "text_delta"; text: string; phase?: AssistantPhase; itemId?: string }
  | { kind: "text_phase"; itemId: string; phase: AssistantPhase }
  | { kind: "thinking_delta"; text: string }
  | { kind: "thinking_signature"; signature: string }
  | {
      kind: "tool_call_start";
      id: string;
      name: string;
      serverHandled?: true;
      input?: unknown;
    }
  | {
      kind: "tool_call_input_delta";
      id: string;
      partial: string;
      /** Display-only hosted progress; final completion owns persistence. */
      provisional?: { input: unknown; result?: HostedToolCompletion["result"] };
    }
  | {
      kind: "tool_call_complete";
      id: string;
      name: string;
      input: unknown;
      serverHandled?: boolean;
      /** A hosted tool's finished output; never dispatched to a local executor. */
      serverResult?: HostedToolCompletion["result"];
    }
  | {
      kind: "message_stop";
      stop_reason: string;
      refusal?: string;
      /**
       * Present when the service did not report a normal end and `stop_reason`
       * is only a lenient reading of how the reply ended: `finishReason` is the
       * service's own reason, absent when the body ended without one. A reader
       * that must prove a reply complete rejects any stop that carries it.
       */
      unconfirmedEnd?: { finishReason?: string };
    }
  | {
      kind: "retry_status";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      status?: number;
      message?: string;
    }
  | { kind: "stream_reset"; reason: string; attempt: number }
  | { kind: "error"; error: string; meta?: ErrorMeta }
  /** A provider or turn notice the reader should see and that resume shows again. */
  | { kind: "turn_notice"; text: string; level: TurnNoticeLevel }
  | {
      kind: "quota_exhausted";
      provider: string;
      model: string;
      resetEpochMs: number | null;
      message: string;
      meta?: ErrorMeta;
      /** The account that signed the refused request, when the refusal came from one. */
      account?: QuotaAccount;
      // "quota" (default when absent) = plan/credit exhaustion — quota UI,
      // turn stops. "rate_limited" = soft 429/529 retry exhaustion — contained
      // error surface, never the plan-quota UI or a whole-turn cancel.
      reason?: "quota" | "rate_limited";
    };

export type ForkEvent =
  | (Extract<ProviderEvent, { kind: "turn_notice" }> & {
      forkId: string;
      parentToolCallId?: string;
    })
  | {
      kind: "fork_start";
      forkId: string;
      name: string;
      provider: ProviderId;
      model: string;
      signInId?: string | null | undefined;
      effort?: EffortLevel;
      description?: string;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_thinking_delta";
      forkId: string;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_text_delta";
      forkId: string;
      text: string;
      // Set on the first text of each reply, and again when a retry starts the reply
      // over, so a view listing the fork's replies keeps one from running into the next.
      startsReply?: boolean;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_tool_dispatch_start";
      forkId: string;
      toolCallId: string;
      toolName: string;
      input: unknown;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_tool_dispatch_complete";
      forkId: string;
      toolCallId: string;
      toolName: string;
      content: string;
      displayContent?: string;
      isError: boolean;
      parentToolCallId?: string;
    }
  | ({
      kind: "fork_usage";
      forkId: string;
      // The fork's own provider/model — usage is attributed to these, not the
      // parent's ambient provider/model (a subagent may run a different model).
      provider?: ProviderId;
      model?: string;
      inputTokens: number;
      outputTokens: number;
      cacheCreationInputTokens?: number;
      cacheReadInputTokens?: number;
      thoughtTokens?: number;
      parentToolCallId?: string;
      isSnapshot?: boolean;
    } & Pick<MessageUsageSnapshot, "contextTokens">)
  | {
      kind: "fork_retry_status";
      forkId: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      reason: string;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_stream_reset";
      forkId: string;
      // Exact char count of fork_text_delta already emitted by the voided
      // attempt — downstream accumulators trim this many chars off their tail.
      discardedChars: number;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_complete";
      forkId: string;
      output: string;
      isError: boolean;
      /** Set when a failed provider request ended the run: what that failure was. */
      failure?: RequestFailure;
      parentToolCallId?: string;
    }
  | {
      kind: "fork_quota_exhausted";
      forkId: string;
      provider: string;
      model: string;
      resetEpochMs: number | null;
      message: string;
      reason?: "quota" | "rate_limited";
      parentToolCallId?: string;
    }
  | {
      kind: "sidechain_persist_error";
      agentId: string;
      parentToolCallId?: string;
      error: string;
    };

export type ForkEventSink = (event: ForkEvent) => void;

export interface DrainedQueuedMessage {
  text: string;
  blocks: ContentBlock[];
  hookContext?: readonly string[];
  queueId?: string;
  pastedImages?: { id: number; data: string; mediaType: string; localPath?: string }[];
  remotePayload?: unknown;
  /** Delivered from a spoken conversation rather than typed at the prompt. */
  fromVoice?: boolean;
  /** Whether the caller may not have seen the latest session messages above. */
  callerMayNotKnow?: boolean;
  /** The durable record that delivered this message into the conversation. */
  recordUuid?: string;
}

/** What moved a running call to the background: the user's key, or queued input sent now. */
export type BackgroundMoveCause = "user" | "queued_input";

export interface BackgroundController {
  signal: (cause?: BackgroundMoveCause) => void;
  isBackgrounded: () => boolean;
  /** What moved the call; absent until it is moved. */
  moveCause?: () => BackgroundMoveCause | undefined;
  /** The agent whose turn made the call; absent for the main conversation. */
  ownerId?: string;
  /**
   * Whether the call has begun executing, past its permission check. A call
   * still waiting on approval has nothing running to move to the background.
   */
  hasStarted?: () => boolean;
  /**
   * Whether the running call can move to the background right now; absent, it
   * always can. An MCP call whose server waits on the user's answer stays put.
   */
  canMoveNow?: () => boolean;
  abort?: () => void;
  taskId?: string;
  signaled?: Promise<void>;
}

export type AgentEvent =
  | ProviderEvent
  | { kind: "turn_start"; turn: number }
  | { kind: "tool_dispatch_start"; id: string; name: string; input: unknown }
  | {
      kind: "tool_dispatch_complete";
      id: string;
      name: string;
      content: string;
      resultContent?: string | ToolResultContentBlock[];
      // Original result text when `content` was replaced by a persisted-output
      // wrapper — display renders this; wire and session records keep the wrapper.
      displayContent?: string;
      isError: boolean;
      meta?: ToolResultMeta;
      /** Tools the result loaded; the session record keeps them so a resume can too. */
      toolReferences?: string[];
    }
  /**
   * A call that never ran: the user declined an earlier call of the same response.
   * `content` is the result the model reads in its place.
   */
  | { kind: "tool_dispatch_skipped"; id: string; name: string; input: unknown; content: string }
  | {
      kind: "tool_dispatch_backgrounded";
      id: string;
      name: string;
      /** The result the model reads in place of the call's own: the background receipt. */
      content: string;
    }
  | { kind: "tool_dispatch_progress"; id: string; name: string; progress: ToolProgress }
  | { kind: "queued_input_drained"; messages: DrainedQueuedMessage[] }
  | { kind: "compact_start"; preTokens: number; threshold: number; window: number }
  | {
      kind: "compact_done";
      mode: "summary" | "failed";
      droppedMessages: number;
      truncatedMessages: number;
      preTokens: number;
      durationMs: number;
      summary?: string;
      error?: string;
      restoredFiles?: { path: string; numLines: number }[];
    }
  | {
      kind: "micro_compact";
      cleared: number;
      kept: number;
      tokensSavedEstimate: number;
      preTokens: number;
      threshold: number;
      clearedToolUseIds?: string[];
    }
  | { kind: "turn_end"; turn: number; stopReason: string }
  /** A /loop wakeup opened the turn; `folds` hides the previous quiet tick. */
  | { kind: "loop_tick"; firedAt: string; text: string; folds: boolean }
  /** A cron task's prompt opened the turn. */
  | { kind: "scheduled_task_fire"; firedAt: string; text: string }
  | { kind: "silent_turn_end_recovery"; turn: number; iteration: number }
  | { kind: "goal_eval_start"; condition: string; iteration: number }
  | ({ kind: "goal_verdict" } & GoalVerdict)
  | { kind: "goal_continue"; condition: string; iteration: number }
  /** A notification no background task owns reached the model; its summary is the row it shows as. */
  | { kind: "notification_delivered"; summary: string }
  /** A message from another conversation reached the model; its row names who wrote it. */
  | ({ kind: "agent_message_delivered" } & AgentMessage)
  /** A Read pulled in an instruction file from a directory below the working directory. */
  | { kind: "instructions_loaded"; displayPath: string }
  | ForkEvent;

/** A warning asks for attention; a notice only reports where things stand. */
export type TurnNoticeLevel = "warning" | "notice";

export type CodexSubAgentLabel =
  | "review"
  | "compact"
  | "memory_consolidation"
  | "collab_spawn"
  | string;
