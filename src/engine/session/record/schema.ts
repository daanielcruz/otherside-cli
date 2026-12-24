import type { CompactionSummaryRef } from "@/engine/session/compact/summary-spill.ts";
import { isTruthyCompactionSummaryRef } from "@/engine/session/compact/summary-spill.ts";
import type { McpCallIdentity } from "@/kernel/mcp/protocol/tool-label.ts";
import type { AgentMessageAddressing } from "@/kernel/std/types/agent-message.ts";
import type { AvailabilityNotice } from "@/kernel/std/types/availability-notice.ts";
import type { TurnNoticeLevel } from "@/kernel/std/types/events.ts";
import type { MemoryScope } from "@/kernel/std/types/memory.ts";
import type {
  AssistantPhase,
  ContentBlock,
  MessageUsageSnapshot,
  ToolResultMeta,
} from "@/kernel/std/types/message.ts";
import type { ModelListing } from "@/kernel/std/types/model-listing.ts";
import type { OpeningNotice } from "@/kernel/std/types/opening-notice.ts";
import {
  canonicalProviderId,
  type ProviderId,
  type ProviderModelRoute,
} from "@/kernel/std/types/provider-ids.ts";

export type Timestamp = string;

export type RecordType =
  | "session_meta"
  | "user_message"
  | "assistant_message"
  | "api_error"
  | "tool_call"
  | "tool_result"
  | "hook_event"
  | "usage"
  | "compaction_mark"
  | "injection_queued"
  | "injection_dequeued"
  | "attachment"
  | "turn_completion"
  | "content_replacement"
  | "worktree_state"
  | "task_plan";

export interface SessionMetaRecord {
  type: "session_meta";
  ts: Timestamp;
  cwd: string;
  /** Atomic provider+model when both are known. Prefer over independent fields. */
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
  effort?: string;
  fastMode?: boolean;
  ultracode?: boolean;
  multiProvider?: boolean;
  /** Read only: the routing mode records from earlier builds carry; "default" was the on state. */
  orchestrationMode?: string;
  remoteEnabled?: boolean;
  permissionMode?: string;
  clientContext?: string;
  /** The extra sign-in the session is fixed to, by provider; absent means standard sign-ins. */
  signIns?: Record<string, string>;
}

export interface UserMessagePastedImage {
  id: number;
  data: string;
  mediaType: string;
  /** Where the paste was written in the image cache, so a replayed chip still opens. */
  localPath?: string;
}

export interface UserMessageRecord {
  type: "user_message";
  ts: Timestamp;
  uuid?: string;
  content: string;
  /** Atomic provider+model when both are known. Prefer over independent fields. */
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
  permissionMode?: string;
  pastedImages?: UserMessagePastedImage[];
  imagePasteIds?: number[];
  inlineImages?: ContentBlock[];
  /** Exact delivered blocks when the model reads different content from the user row. */
  modelContent?: ContentBlock[];
  attachments?: unknown[];
  queueId?: string;
  submissionId?: string;
  entrypoint?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
  isRemote?: boolean;
  /** Work a spoken conversation's voice model handed to the session. */
  fromVoice?: boolean;
  /** The turn carried a recording of the user's speech, which is never stored. */
  speechAttached?: boolean;
  /** A meta message the model reads and no surface shows. */
  modelOnly?: boolean;
  /** Set when another conversation sent this message; `content` is its addressed text. */
  agentMessage?: AgentMessageAddressing;
}

export interface AssistantRequestUsage extends Pick<MessageUsageSnapshot, "contextTokens"> {
  input_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  request_count: number;
}

export interface AssistantMessageRecord {
  type: "assistant_message";
  ts: Timestamp;
  uuid?: string;
  content: string;
  textRuns?: Array<{ text: string; phase?: AssistantPhase }>;
  thinking?: string;
  thinkingSignature?: string;
  usage?: AssistantRequestUsage;
  /** A copy of a response another session made and counted: its usage describes context here, never spend. */
  carried?: true;
  /** Atomic provider+model when both are known. Prefer over independent fields. */
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
  producedAccount?: string;
  entrypoint?: string;
  requestId?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
}

export interface ApiErrorRecord {
  type: "api_error";
  ts: Timestamp;
  uuid?: string;
  content: string;
  error: string;
  provider?: string;
  model?: string;
  status?: number;
  attempt?: number;
  requestId?: string;
  truncatedAfterOutput?: true;
  isSidechain?: boolean;
  agentId?: string;
  parentToolCallId?: string;
  parentAgentId?: string;
  agentDepth?: number;
}

export interface ToolCallRecord {
  type: "tool_call";
  ts: Timestamp;
  uuid?: string;
  tool_name: string;
  args: unknown;
  call_id: string;
  /** How the serving MCP server named itself and this tool. Absent off MCP. */
  mcpIdentity?: McpCallIdentity;
  /** Atomic provider+model when both are known. Prefer over independent fields. */
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
  isMeta?: boolean;
  modelOnly?: boolean;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
}

export interface ToolResultRecord {
  type: "tool_result";
  ts: Timestamp;
  uuid?: string;
  call_id: string;
  result: unknown;
  is_error: boolean;
  toolUseResult?: unknown;
  meta?: ToolResultMeta;
  /** Atomic agent identity when known. Prefer this over bare agentModel. */
  agentRoute?: ProviderModelRoute;
  agentSignInId?: string | null;
  /** @deprecated Prefer agentRoute. Still written for older readers. */
  agentModel?: string;
  isMeta?: boolean;
  modelOnly?: boolean;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
  /** The calls an agent made under this call, as its row listed them when it ended. */
  nestedCalls?: NestedToolCall[];
}

/** A call an agent made under one of its caller's tool calls. */
export interface NestedToolCall {
  toolName: string;
  args: unknown;
  /** Resolved while the call ran, so the row still names its server after the server is gone. */
  mcpIdentity?: McpCallIdentity;
}

export interface HookEventRecord {
  type: "hook_event";
  ts: Timestamp;
  kind: string;
  payload: unknown;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
}

export interface UsageRecord {
  type: "usage";
  ts: Timestamp;
  provider: ProviderId;
  model: string;
  session_id: string;
  request_count: number;
  input_tokens: number;
  output_tokens: number;
  thought_tokens: number;
  cache_creation_input_tokens: number;
  cache_read_input_tokens: number;
  estimated?: boolean | undefined;
  /**
   * Set on a record standing for the summed spend of history a resume did not
   * materialize. It counts toward spend totals but is never a context snapshot:
   * a sum says nothing about how full the window was at any single request.
   */
  rollup?: boolean | undefined;
  /** A copy of spend another session made and counted. */
  carried?: true;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
}

export interface PreservedSegment {
  headUuid: string;
  tailUuid: string;
  anchorUuid: string;
}

export interface CompactKeepList {
  uuids: string[];
  anchorUuid: string;
}

/**
 * Wire-only pointer to a preserved image already stored in full on an earlier
 * compaction mark. In-memory records always carry the resolved blocks.
 */
export interface PreservedImageRef {
  type: "image_ref";
  markUuid: string;
  index: number;
}

export interface CompactionMarkRecord {
  type: "compaction_mark";
  ts: Timestamp;
  uuid?: string;
  summary_ref: CompactionSummaryRef;
  /** Atomic provider+model when both are known. Prefer over independent fields. */
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
  version?: number;
  leafUuid?: string;
  preservedSegment?: PreservedSegment;
  preservedMessages?: CompactKeepList;
  preTokens?: number;
  trigger?: "auto" | "manual" | "rapid_refill_trip" | "circuit_breaker_trip" | "auto_failure";
  preservedImages?: (ContentBlock | PreservedImageRef)[];
  error?: string;
  rapidRefillCount?: number;
  consecutiveFailures?: number;
  /** The summarized conversation held talk the voice of a call said; its summary says so. */
  includedVoiceCallTalk?: true;
  /**
   * The texts the conversation went on from, exactly as they were sent: the summary,
   * then the files and agents restored beside it. Rebuilding them later would read
   * files that changed since, and every request after it would begin differently.
   */
  continuationTexts?: string[];
  /** The searched tools still loaded when the turns that loaded them were summarized. */
  loadedTools?: string[];
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
}

/** A conversation turn: what the user said or what the model answered. */
export function isMessageRecord(record: SessionRecord): boolean {
  return record.type === "user_message" || record.type === "assistant_message";
}

export function isCompactionBoundary(record: CompactionMarkRecord): boolean {
  return isTruthyCompactionSummaryRef(record.summary_ref);
}

/** Index of the last compaction boundary, or -1 when the records hold none. */
export function lastCompactionBoundaryIndex(records: readonly SessionRecord[]): number {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i];
    if (rec?.type === "compaction_mark" && isCompactionBoundary(rec)) return i;
  }
  return -1;
}

export interface InjectionQueuedRecord {
  type: "injection_queued";
  ts: Timestamp;
  text: string;
  source?: string;
  queueId?: string;
  originalText?: string;
  blocks?: ContentBlock[];
  pastedImages?: UserMessagePastedImage[];
  remotePayload?: unknown;
}

// Records that a queued user input left the queue WITHOUT being delivered to
// the model: cancel restored its text to the prompt, or a rewind cut the
// conversation it belonged to. Replay treats it like a delivery: it consumes
// one earlier queued copy of the same text so resume/rewind never re-deliver
// input the user took back.
export interface InjectionDequeuedRecord {
  type: "injection_dequeued";
  ts: Timestamp;
  text: string;
  queueId?: string;
}

export interface QueuedCommandAttachment {
  type: "queued_command";
  /** Receipt for an agent-originated item, separate from user queue identities. */
  notificationId?: string;
  prompt: string;
  commandMode?: "prompt" | "task-notification";
  isMeta?: boolean;
}

// Where a goal stands. A marker (`sentinel`) says a goal was set or ended and
// paints nothing; a verdict carries what a check concluded and is the row the
// transcript shows, live and after resume.
export interface GoalStatusAttachment {
  type: "goal_status";
  condition: string;
  met: boolean;
  sentinel?: true;
  cleared?: boolean;
  failed?: boolean;
  reason?: string;
  iteration?: number;
  durationMs?: number;
  tokens?: number;
}

export function goalSetMarker(condition: string): GoalStatusAttachment {
  return { type: "goal_status", met: false, sentinel: true, condition };
}

export function goalEndedMarker(condition: string): GoalStatusAttachment {
  return { type: "goal_status", met: true, sentinel: true, condition };
}

// One /loop wakeup opening a turn. The record's `ts` is when the tick fired; a tick
// that hides the quiet ticks before it carries the streak it now stands for.
export interface LoopTickAttachment {
  type: "loop_tick";
  prompt: string;
  quietStreak?: number;
  quietSince?: Timestamp;
}

// A cron task firing a prompt into the session. The record's `ts` is when it fired.
export interface ScheduledTaskFireAttachment {
  type: "scheduled_task_fire";
  prompt: string;
}

// A line about how a turn ended. It is shown again when the session resumes,
// and never reaches the model.
export interface TurnNoticeAttachment {
  type: "turn_notice";
  text: string;
  level: TurnNoticeLevel;
}

// An instruction file a Read pulled in from a directory below the session's
// working directory, with the content the model received beside that turn's
// results. Resume hands the content back to the model at the same point and
// shows the line again.
export interface InstructionsLoadedAttachment {
  type: "instructions_loaded";
  path: string;
  /** The path as shown, relative to the working directory the file loaded under. */
  displayPath: string;
  content?: string;
}

// What changed in what the conversation can load or must know about its
// servers, delivered to the model at the end of a round. Resume hands it back
// at the same point, so what the conversation was told survives a restart; the
// transcript shows nothing for it.
export interface AvailabilityNoticeAttachment {
  type: "availability_notice";
  notice: AvailabilityNotice;
}

export interface OpeningFileRecord {
  path: string;
  scope: MemoryScope;
  content: string;
}

export interface ConversationOpeningAttachment {
  type: "conversation_opening";
  cwd: string;
  files: OpeningFileRecord[];
  currentDate?: string;
  gitStatus?: string;
  scratchpad?: string;
  modelListings?: ModelListing[];
}

export interface OpeningNoticeAttachment {
  type: "opening_notice";
  notice: OpeningNotice;
}

// A spoken conversation went live. Shown as a line again on resume; it never reaches the
// chat model.
export interface VoiceChatStartedAttachment {
  type: "voice_chat_started";
  conversationId: string;
  /** The provider holding the call, by its display name. */
  provider: string;
  startedAt: Timestamp;
}

/** How a spoken conversation ended. */
export type VoiceChatEndCause =
  | "stopped"
  | "refused"
  | "lost"
  | "devices"
  | "sessionClosed"
  | "shutdown";

/** One finished turn of a spoken conversation, as the user or the voice said it. */
export interface VoiceChatTalkLine {
  speaker: "user" | "model";
  text: string;
  at: Timestamp;
  /** A model turn the user spoke over. */
  interrupted?: true;
  /** A user line the voice handed to the session as work: its prompt row carries the words. */
  becameWork?: true;
  /**
   * The utterance a user line closes, as the provider names it. A later line of the same call
   * and utterance carries that utterance's final words and replaces this one's.
   */
  turnId?: string;
}

/** One finished turn of a spoken conversation, or work it handed over to the session. */
export type VoiceChatLine =
  | VoiceChatTalkLine
  | {
      speaker: "work";
      at: Timestamp;
      /** The request in words, when it says more than the instructions around it. */
      request?: string;
      /** The session's answer as the voice model received it. */
      answer?: string;
      failed?: true;
    };

// One finished turn of a spoken conversation, kept the moment it was said so the talk outlives
// a process that dies before the call ends. The call's closing record holds it again in order;
// alone it shows nothing and never reaches the chat model.
export interface VoiceChatLineAttachment {
  type: "voice_chat_line";
  conversationId: string;
  provider: string;
  line: VoiceChatTalkLine;
}

// A spoken conversation that ended: when, how long, how, and what was said in order, as text
// only. Shown again on resume; it never reaches the chat model, which received the work it
// was handed as ordinary user messages.
export interface VoiceChatAttachment {
  type: "voice_chat";
  conversationId: string;
  provider: string;
  startedAt: Timestamp;
  stoppedAt: Timestamp;
  durationMs: number;
  cause: VoiceChatEndCause;
  lines: VoiceChatLine[];
}

export interface ForeignAttachment {
  type: string;
  [key: string]: unknown;
}

export interface AttachmentRecord extends Pick<ToolResultRecord, "agentRoute" | "agentSignInId"> {
  type: "attachment";
  ts: Timestamp;
  uuid?: string;
  attachment:
    | GoalStatusAttachment
    | QueuedCommandAttachment
    | LoopTickAttachment
    | ScheduledTaskFireAttachment
    | TurnNoticeAttachment
    | InstructionsLoadedAttachment
    | AvailabilityNoticeAttachment
    | ConversationOpeningAttachment
    | OpeningNoticeAttachment
    | VoiceChatStartedAttachment
    | VoiceChatLineAttachment
    | VoiceChatAttachment
    | ForeignAttachment;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
  /** Set when the attachment delivered a message from another conversation. */
  agentMessage?: AgentMessageAddressing;
}

export interface TurnCompletionRecord {
  type: "turn_completion";
  ts: Timestamp;
  durationMs: number;
}

/**
 * Worktree-state stamp: appended whenever the session's active worktree
 * changes (enter, exit, restore, failed restore). The latest stamp is the
 * resume-time source of truth for worktree restoration; `state: null` records
 * an explicit exit. The project-config slot is a secondary index of the same
 * state, kept for cross-session discovery (stranded-transcript match set).
 */
export interface WorktreeStateRecord {
  type: "worktree_state";
  ts: Timestamp;
  sessionId: string;
  state: Record<string, unknown> | null;
}

/**
 * The main conversation's task list as it stood after a change. The list itself
 * lives outside the transcript and keeps no history, so each change leaves this
 * picture for a reader that shows the conversation later.
 */
export interface TaskPlanRecord {
  type: "task_plan";
  ts: Timestamp;
  tasks: Array<{ subject: string; status: "pending" | "in_progress" | "completed" }>;
}

export interface ToolOutputArchiveSessionRecord {
  type: "content_replacement";
  ts: Timestamp;
  kind: "tool-result";
  toolUseId: string;
  replacement: string;
  isSidechain?: boolean;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentId?: string | undefined;
}

export type SessionRecord =
  | SessionMetaRecord
  | UserMessageRecord
  | AssistantMessageRecord
  | ApiErrorRecord
  | ToolCallRecord
  | ToolResultRecord
  | HookEventRecord
  | UsageRecord
  | CompactionMarkRecord
  | InjectionQueuedRecord
  | InjectionDequeuedRecord
  | AttachmentRecord
  | TurnCompletionRecord
  | ToolOutputArchiveSessionRecord
  | WorktreeStateRecord
  | TaskPlanRecord;

export const KNOWN_TYPES: ReadonlySet<RecordType> = new Set([
  "session_meta",
  "user_message",
  "assistant_message",
  "api_error",
  "tool_call",
  "tool_result",
  "hook_event",
  "usage",
  "compaction_mark",
  "injection_queued",
  "injection_dequeued",
  "attachment",
  "turn_completion",
  "content_replacement",
  "worktree_state",
  "task_plan",
]);

export interface SessionStamp {
  sessionId: string;
  /** Always the project storage cwd (transcript identity), never the active worktree path. */
  cwd: string;
  version?: string;
  gitBranch?: string;
}

export interface OsCompactionSidecar {
  summaryRef: unknown;
  version?: number;
  trigger?: CompactionMarkRecord["trigger"];
  preservedSegment?: PreservedSegment;
  preservedMessages?: CompactKeepList;
  preTokens?: number;
  preservedImages?: (ContentBlock | PreservedImageRef)[];
  error?: string;
  rapidRefillCount?: number;
  consecutiveFailures?: number;
  includedVoiceCallTalk?: true;
  continuationTexts?: string[];
  loadedTools?: string[];
}

export interface OsSidecar extends Pick<MessageUsageSnapshot, "contextTokens"> {
  /** Atomic provider+model when both are known. Prefer over independent fields. */
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
  producedAccount?: string;
  carried?: true;
  thoughtTokens?: number;
  requestCount?: number;
  parentToolCallId?: string;
  parentAgentId?: string;
  agentDepth?: number;
  pastedImages?: UserMessagePastedImage[];
  imagePasteIds?: number[];
  attachments?: unknown[];
  queueId?: string;
  submissionId?: string;
  isRemote?: boolean;
  fromVoice?: boolean;
  speechAttached?: boolean;
  modelOnly?: boolean;
  modelContent?: ContentBlock[];
  compaction?: OsCompactionSidecar;
  effort?: string;
  fastMode?: boolean;
  ultracode?: boolean;
  remoteEnabled?: boolean;
  permissionMode?: string;
  clientContext?: string;
  signIns?: Record<string, string>;
  toolResultMeta?: ToolResultMeta;
  mcpIdentity?: McpCallIdentity;
  agentMessage?: AgentMessageAddressing;
  nestedCalls?: NestedToolCall[];
  /** Atomic agent identity (new). Prefer over bare agentModel. */
  agentRoute?: ProviderModelRoute;
  agentSignInId?: string | null;
  /** Legacy bare model; still read when agentRoute is absent. */
  agentModel?: string;
  /** Legacy companion to agentModel when the full route was not written. */
  agentProvider?: string;
}

export interface ForeignMessageEnvelope {
  type?: string;
  uuid?: string;
  timestamp?: string;
  cwd?: string;
  message?: {
    role?: string;
    content?: unknown;
  };
  toolUseResult?: unknown;
  toolUseId?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  summary?: string;
  leafUuid?: string;
}

export function nowIso(): Timestamp {
  const d = new Date();
  return d.toISOString();
}

export function isTranscriptLinked(type: RecordType): boolean {
  return (
    type === "user_message" ||
    type === "assistant_message" ||
    type === "api_error" ||
    type === "tool_call" ||
    type === "tool_result" ||
    type === "attachment" ||
    type === "compaction_mark"
  );
}

export function providerFromModelId(model: string): ProviderId | undefined {
  return /^claude-/.test(model) ? "anthropic" : undefined;
}

/**
 * Normalize independent provider/model (and optional route) into an atomic route.
 * - Prefer an explicit valid `route`.
 * - When loose provider+model both exist, form a route if provider is a ProviderId.
 * - When route and loose fields disagree, keep the route and drop the loose halves
 *   that conflict (validation = route wins).
 * - Legacy single-half records stay as independent fields with no route.
 */
export function normalizeRecordRoute(fields: {
  route?: ProviderModelRoute | { provider?: string; model?: string } | undefined;
  provider?: string | undefined;
  model?: string | undefined;
}): {
  route?: ProviderModelRoute;
  provider?: string;
  model?: string;
} {
  const explicit = coerceRoute(fields.route);
  if (explicit) {
    const out: { route: ProviderModelRoute; provider: string; model: string } = {
      route: explicit,
      provider: explicit.provider,
      model: explicit.model,
    };
    return out;
  }
  const provider = canonicalProviderId(fields.provider);
  const model = typeof fields.model === "string" ? fields.model : undefined;
  if (provider !== undefined && model !== undefined) {
    const route = { provider, model };
    return { route, provider: route.provider, model: route.model };
  }
  return {
    ...(typeof fields.provider === "string" ? { provider: provider ?? fields.provider } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

function coerceRoute(
  value: ProviderModelRoute | { provider?: string; model?: string } | undefined,
): ProviderModelRoute | undefined {
  if (!value) return undefined;
  const provider = canonicalProviderId(value.provider);
  if (!provider) return undefined;
  if (typeof value.model !== "string" || value.model.length === 0) return undefined;
  return { provider, model: value.model };
}
