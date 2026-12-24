import type { NestedToolCall, VoiceChatAttachment } from "@/engine/session/record/schema.ts";
import type { ContextUsageData } from "@/engine/session/usage/context.ts";
import type { McpCallIdentity } from "@/kernel/mcp/protocol/tool-label.ts";
import type { AgentMessageAddressing } from "@/kernel/std/types/agent-message.ts";
import type { ToolProgressMeter, TurnNoticeLevel } from "@/kernel/std/types/events.ts";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";

export const TRANSCRIPT_SETTLEMENT_STATES = ["provisional", "mutable-live", "settled"] as const;

export type TranscriptSettlementState = (typeof TRANSCRIPT_SETTLEMENT_STATES)[number];

/** A transcript mutation over the single store SoT. */
export type TranscriptUpdate = (entries: readonly TranscriptEntry[]) => readonly TranscriptEntry[];

/** What `setTranscript` accepts: a full replacement or an updater. */
export type TranscriptWrite = readonly TranscriptEntry[] | TranscriptUpdate;

export type TranscriptKind =
  | "user"
  | "bash_input"
  | "assistant"
  | "system"
  | "tool"
  | "thinking"
  | "slash_error"
  | "skill"
  | "retry"
  | "compact_done"
  | "command_output"
  | "compaction"
  | "quota_gutter"
  | "api_error"
  | "ask_answer"
  | "task_notice"
  | "agent_message"
  | "goal_status"
  | "instructions_loaded"
  | "voice_chat"
  | "voice_line";

/** A call an agent made, as its caller's row lists it. */
export interface NestedToolEntry extends NestedToolCall {
  running: boolean;
  content?: string;
  isError?: boolean;
}

export type SkillProgressItem =
  | { kind: "text"; text: string }
  | {
      kind: "tool";
      toolName: string;
      args: unknown;
      status: "running" | "ok" | "error";
    };

export interface TranscriptImage {
  id?: number;
  mediaType?: string;
  localPath?: string;
}

export type AskAnswerPayload =
  | { declined: true }
  | { declined: false; answers: { question: string; answer: string }[] };

export interface TranscriptEntry {
  id: string;
  kind: TranscriptKind;
  /** Producer-owned lifecycle. Omitted entries retain the v1 compatibility policy. */
  settlementState?: TranscriptSettlementState;
  title?: string;
  text: string;
  anchor?: string;
  input?: string;
  isError?: boolean;
  /** A system line that warns or notes where things stand, rather than reporting a failure. */
  level?: TurnNoticeLevel;
  resultMeta?: ToolResultMeta;
  /** Recorded with an MCP call so its label outlives the server that served it. */
  mcpIdentity?: McpCallIdentity;
  muted?: boolean;
  /** Rendered only on the detailed transcript screen (replayed reasoning). */
  detailOnly?: boolean;
  /** The line a /loop wakeup opens its turn with; a quiet tick folds back to it. */
  loopTick?: true;
  continuation?: boolean;
  nested?: NestedToolEntry[];
  /** Atomic agent identity when known. Prefer over bare agentModel/agentProvider. */
  agentRoute?: ProviderModelRoute;
  agentModel?: string;
  agentProvider?: ProviderId;
  agentSignInId?: string | null | undefined;
  /** Atomic producer identity when known. Prefer over bare producedBy/producedModel. */
  producedRoute?: ProviderModelRoute;
  producedBy?: string;
  producedModel?: string;
  isBackgrounded?: boolean;
  streaming?: boolean;
  liveOutput?: string;
  liveMeter?: ToolProgressMeter;
  skillName?: string;
  progress?: SkillProgressItem[];
  isActive?: boolean;
  startedAt?: number;
  completedAt?: number;
  inputTokens?: number;
  outputTokens?: number;
  images?: TranscriptImage[];
  contextUsage?: ContextUsageData;
  filesRead?: { path: string; numLines: number }[];
  askPayload?: AskAnswerPayload;
  /** Who wrote an `agent_message` row's text and whom it reached. */
  agentMessage?: AgentMessageAddressing;
  /** What a goal check concluded, on a `goal_status` row. */
  goalVerdict?: GoalVerdict;
  /** The spoken conversation a `voice_chat` row holds. */
  voiceChat?: VoiceChatAttachment;
  /**
   * Words said aloud in a spoken conversation, and who said them: a request the voice
   * handed over, or a line the voice exchanged with the user by itself.
   */
  spokenBy?: "user" | "model";
  /** The line that closes a turn of the session's model. */
  endsTurn?: true;
}
