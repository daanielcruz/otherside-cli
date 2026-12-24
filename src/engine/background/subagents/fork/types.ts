import type { PermissionResolver } from "@/engine/agents/agent-context.ts";
import type { ParsedHooks } from "@/engine/agents/frontmatter.ts";
import type { Worktree } from "@/engine/background/subagents/worktree.ts";
import type { TurnFailure } from "@/engine/queue/turn/turn-error.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import type { SkillForkStart } from "@/engine/skills/registry.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import type { AssembledTurnSnapshot, ProviderToolDeclaration } from "@/engine/translator/index.ts";
import type { McpServerSpec } from "@/kernel/mcp/index.ts";
import type { AgentMessageAddressing } from "@/kernel/std/types/agent-message.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ForkEventSink } from "@/kernel/std/types/events.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { PermissionMode } from "@/kernel/std/types/permission-mode.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { RequestedForkRoute } from "./route-override.ts";
import type { AgentSteer } from "./steering.ts";

export interface SubagentInvocation {
  subagentType: string;
  prompt: string;
  description?: string;
  runInBackground?: boolean;
  parentToolCallId?: string | undefined;
  forkId?: string | undefined;
  modelOverride?: string | undefined;
  providerOverride?: string | undefined;
  /** The effort the caller asked this agent to run at, settled against the routed model. */
  effortOverride?: EffortLevel | undefined;
  permissionMode?: PermissionMode | undefined;
  isolation?: "worktree" | undefined;
}

export interface SubagentQuotaExhausted {
  provider: string;
  model: string;
  resetEpochMs: number | null;
  message: string;
  /** "rate_limited": throttling or overload that outlasted the retries, not a spent plan. */
  reason?: "quota" | "rate_limited";
}

export interface SubagentResult {
  output: string;
  isError: boolean;
  requestError?: TurnFailure;
  structured?: unknown;
  stopReason?: string;
  outputTokens?: number;
  durationMs?: number;
  quotaExhausted?: SubagentQuotaExhausted;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeDeleted?: boolean;
  worktreeWarning?: string;
  // Spawn-time gaps in the agent's own definition (a declared skill that is not
  // loaded, an inline MCP server that would not connect). The run proceeds
  // without them, so they ride out on the caller's tool result.
  setupWarnings?: readonly string[];
}

export type SidechainRecord = Extract<
  SessionRecord,
  {
    type:
      | "user_message"
      | "assistant_message"
      | "api_error"
      | "tool_call"
      | "tool_result"
      | "usage"
      | "content_replacement"
      | "attachment"
      | "compaction_mark";
  }
>;

export interface ForkSpec {
  ctx: RequestContext;
  name: string;
  body: string;
  allowSet: Set<string> | null;
  prompt: string;
  description?: string | undefined;
  sink?: ForkEventSink | undefined;
  parentToolCallId?: string | undefined;
  agentId?: string | undefined;
  forkId?: string | undefined;
  initialMessages?: Message[] | undefined;
  // A resumed run reuses the spawn-time sidecar; rewriting it would replace the
  // original mode/isolation/directive with resume-time fallbacks.
  preserveDurableSpec?: boolean | undefined;
  inheritParentTurn?: boolean | undefined;
  /** The parent turn as the fork took it at its creation; a resume finds it here. */
  parentTurn?: AssembledTurnSnapshot | undefined;
  extraDeclarations?: ProviderToolDeclaration[] | undefined;
  scopedTools?: readonly ToolHandler[] | undefined;
  skillMessages?: Message[] | undefined;
  // Definition gaps found while building the spec; the run reports them on its
  // SubagentResult so the caller's tool result carries them.
  setupWarnings?: readonly string[] | undefined;
  agentHooks?: ParsedHooks | null | undefined;
  allowedAgentTypes?: string[] | undefined;
  allowNestedAgents?: boolean | undefined;
  outputSchema?: Record<string, unknown> | undefined;
  isolation?: "worktree" | undefined;
  worktreeKey?: string | undefined;
  // A pre-created worktree the caller owns end-to-end: the fork runs inside it
  // but neither creates nor tears it down (the owner manages the lease and the
  // single cleanup after all retries and the durable result). Absent → the fork
  // self-manages an isolation worktree keyed by worktreeKey/forkId.
  worktree?: Worktree | undefined;
  deferredAllow?: ReadonlySet<string> | undefined;
  maxTurns?: number | undefined;
  // Agent-definition permission mode; pinned unconditionally at spawn. A live
  // broker yolo/accept-edits still wins per decision in permission resolution.
  permissionMode?: PermissionMode | undefined;
  // Distinguishes a definition-pinned mode from a mode inherited through ctx so
  // durable resume can refresh the latter from the live broker.
  permissionModeIsDefinitionPinned?: boolean | undefined;
  // Named background agents cannot bubble permission prompts to the parent.
  // Forks and other user-steered sidechains leave this unset.
  shouldAvoidPermissionPrompts?: boolean | undefined;
  pendingUserInputDrainer?: (() => AgentSteer[]) | undefined;
  // Image blocks belonging to `prompt` (agent-view resume with pasted images):
  // persisted with the prompt's user_message record so a later resume rebuilds
  // the conversation with the images, not text alone.
  promptInlineImages?: ContentBlock[] | undefined;
  // Who sent `prompt`, when another conversation's message resumed the agent:
  // persisted with the prompt's user_message record so its row names the sender.
  promptAgentMessage?: AgentMessageAddressing | undefined;
  inlineMcpServers?: readonly McpServerSpec[] | null | undefined;
}

export interface SkillForkInvocation {
  ctx: RequestContext;
  name: string;
  body: string;
  /** What the user typed after the command's name; empty when nothing was. */
  args: string;
  /** What the skill's agent starts from; absent means its instructions alone. */
  forkStart?: SkillForkStart | undefined;
  /** The conversation as it stood when the skill was run; empty or absent when there is none. */
  conversation?: readonly Message[] | undefined;
  parentToolCallId?: string | undefined;
  /** A background run passes its task id, so the fork's inbox and transcript answer to it. */
  forkId?: string;
  permissionResolver: PermissionResolver;
}

export interface ForkInvocation {
  directive: string;
  description?: string;
  runInBackground?: boolean;
  parentToolCallId?: string | undefined;
  forkId?: string | undefined;
  name?: string | undefined;
  permissionMode?: PermissionMode | undefined;
  isolation?: "worktree" | undefined;
  // Requested route as a {provider, model} pair. Absent inherits the session
  // route; a differing pair needs the "Multi-provider" setting plus approval.
  route?: RequestedForkRoute | undefined;
  /** The result the fork reads for a call its parent left open. */
  openCallResult?: string | undefined;
}
