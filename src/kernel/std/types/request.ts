import type { ServerInstruction } from "@/kernel/std/types/availability-notice.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type {
  BackgroundController,
  CodexSubAgentLabel,
  ForkEventSink,
  ToolProgressSink,
} from "@/kernel/std/types/events.ts";
import type { Message, ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestSigner } from "@/kernel/std/types/quota-account.ts";
import type { HostedSearchSettings } from "@/kernel/std/types/search.ts";

export type { PermissionMode };

export interface BrokerState {
  provider: ProviderId;
  model: string;
  effort: EffortLevel | null;
  fastMode: boolean;
  permissionMode: PermissionMode;
  ultracode?: boolean;
  /** Session-scoped Multi-provider setting; config only seeds new sessions. */
  multiProvider: boolean;
}

export interface BrokerHandle {
  read(): Readonly<BrokerState>;
  dispatch(event: { kind: string; [key: string]: unknown }): void;
}

export interface ScopedToolHandler {
  schema: {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
  };
  run(call: ToolCall, ctx: RequestContext): Promise<ToolResult>;
  coerceInput?(input: unknown): unknown;
  steerValidationError?(input: unknown): string | null;
}

export interface ToolOutputArchive {
  observedCallIds: Set<string>;
  notices: Map<string, string>;
}

/** The context a round of tool calls may still fill before the conversation compacts. */
export interface ContextRoom {
  /** Tokens at which the conversation compacts. */
  threshold: number;
  /** Tokens the conversation holds now, plus what earlier reads in the round claimed. */
  used(): number;
  /** Records tokens a read added to the context this round. */
  claim(tokens: number): void;
}

/** Explicit sign-in override bound to one provider: an extra id, or null for the standard sign-in. */
export interface SignInOverride {
  provider: ProviderId;
  signInId: string | null;
}

export interface BashBatchSlot {
  readonly batchId: number;
  readonly index: number;
  readonly ready: Promise<void>;
  readonly isReadyNow: boolean;
  readonly hasPriorDetached: () => boolean;
  readonly whenPriorDetached: Promise<void>;
  readonly markDetached: () => void;
  readonly done: () => void;
}

export interface BashMessageBatch {
  claim(): BashBatchSlot;
}

export interface RequestContext {
  historyOrigin?: "new" | "cold_resume" | "cleared";
  clientContext?: string;
  sessionMcpInstructions?: readonly ServerInstruction[];
  provider: ProviderId;
  model: string;
  /** Explicit sign-in override for a job, bound to one provider so it is ignored for any other. */
  signInOverride?: SignInOverride | undefined;
  effort: EffortLevel | null;
  fastMode?: boolean;
  xaiSearch?: HostedSearchSettings;
  // Full off: drop reasoning entirely (effort + transcript). Internal one-shots
  // only (title/summary/classify) — never the main agent or sub-agents.
  disableThinking?: boolean;
  // Keep reasoning (effort + continuity), drop only the displayed summary
  // transcript. Set per sub-agent/fork. Anthropic honors it by omitting the
  // thinking `display` field (bare adaptive → no summary text); a no-op on
  // providers that can't decouple the summary from effort (zai/deepseek/kimi).
  suppressThinkingSummary?: boolean;
  // Session-level setting for Anthropic adaptive thinking summaries. Omitted
  // means visible, preserving the default for contexts built outside the agent.
  showThinkingSummaries?: boolean;
  permissionMode: PermissionMode;
  permissionModeIsFixed?: boolean;
  // Multi-provider ("Multi-provider" in /config, absent = off): delegated agents
  // and workflow steps may pin any available provider + model pair; off, they
  // stay on the session's provider. An agent spawn or a SendMessage resume that
  // pins a pair other than the session route also needs it, plus the user's
  // approval of the cost prompt. Carried into tools and prompt assembly.
  multiProvider?: boolean;
  // Set after a stream idle timeout: a wedged pooled socket looks healthy to
  // the pool, so every retry through it stalls again. Sticky for the rest of
  // this request; fetch-based streams then bypass the pool (keepalive:false).
  freshConnection?: boolean;
  // Stable across every tool-loop subrequest within one user turn, fresh per
  // new turn. Providers whose wire fingerprint distinguishes "same query,
  // follow-up subrequest" from "new query" (zai) key off this instead of
  // ctx object identity, which churns every makeRequestContext() call.
  turnId?: string;
  // The prompt the turn answers and where it stands in the session; agents a
  // turn starts carry their parent's.
  promptPosition?: PromptPosition;
  // The rewind turn a context's file mutations are snapshotted under, frozen at
  // dispatch. A background sub-agent/skill shares the parent's sessionId but can
  // mutate files long after its spawning turn ends, so resolving the turn from
  // the session-global armed turn misattributes the snapshot to whatever turn is
  // armed now; carrying it here pins the snapshot to the spawning turn instead.
  rewindTurnId?: string;
  // Identifies the executing subagent's inbox id; undefined in the main conversation.
  agentId?: string;
  // The agent type a subagent runs as, as the model named it (`general-purpose`,
  // `explore`, a custom agent's id); undefined in the main conversation.
  agentType?: string;
  // Whether that agent type is one of ours or one the user or a project defined.
  agentTypeIsBuiltin?: boolean;
  // The agent runs as a step of a workflow, not for a turn that waits on it.
  workflowAgent?: boolean;
  sessionId: string;
  /**
   * Mutable active cwd seen by the model/tools. Session worktree enter/exit
   * and Agent isolation rewrite this via RequestContext/session state —
   * never process.chdir() (that would corrupt concurrent background agents).
   */
  cwd: string;
  additionalWorkingDirectories?: ReadonlySet<string>;
  // Pre-isolation / project storage cwd. Worktree enter rewrites `cwd` so tools
  // run inside the worktree; persistence (transcripts, tool-results) must stay
  // keyed to the project the session was started in (session.storageCwd), so
  // consumers prefer this / storageCwd when set.
  originalCwd?: string;
  worktreeRoot?: string;
  broker?: BrokerHandle;
  eventSink?: ForkEventSink;
  progressSink?: ToolProgressSink;
  backgroundController?: BackgroundController;
  /** Told once the call has passed its permission check and begins executing. */
  onExecutionStart?: () => void;
  abortSignal?: AbortSignal;
  subagentLabel?: CodexSubAgentLabel;
  cacheRole?: "title" | "side-question";
  requestRole?: "memory_recall" | "title";
  responseRequestId?: string;
  /** Renewed for every attempt; shared by the copies a transport makes of the context. */
  signer?: RequestSigner;
  agentOwnerId?: string;
  parentAgentOwnerId?: string;
  parentThreadId?: string;
  agentic?: boolean;
  parentMessages?: Message[];
  endConversation?: () => void;
  isForkChild?: boolean;
  /** The request summarizes the conversation for compaction rather than answering a turn. */
  isCompaction?: boolean;
  forkAllowSet?: ReadonlySet<string> | null | undefined;
  forkDeferredAllow?: ReadonlySet<string> | null | undefined;
  scopedToolHandlers?: ReadonlyMap<string, ScopedToolHandler>;
  /**
   * Every tool declared on the request the model is answering. A search for one
   * it already holds — a request-specific StructuredOutput included — finds it
   * instead of reading as missing.
   */
  declaredToolNames?: ReadonlySet<string>;
  toolOutputArchive?: ToolOutputArchive;
  contextRoom?: ContextRoom;
  bgTaskId?: string | undefined;
  childTaskIdMap?: Map<string, string> | undefined;
  bashMessageBatch?: BashMessageBatch | undefined;
}
