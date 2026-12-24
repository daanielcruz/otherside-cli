import { recordCodexRawReplayDiagnostic } from "@/devtools/codex-raw-stream.ts";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import { get as getAgent, type SubagentDef } from "@/engine/agents/registry.ts";
import { snapshotMessages } from "@/engine/background/subagents/resume-messages.ts";
import { setRoute } from "@/engine/background/tasks/background.ts";
import { agentRunRoute } from "@/engine/background/tasks/progress.ts";
import { settleEffortForModel } from "@/engine/model/catalog.ts";
import { decideLaunchOnFreshQuota } from "@/engine/model/facts/launch-quota.ts";
import { commandForkPrompt, commandInvocationHeader } from "@/engine/session/command-invocation.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  assembleForkMessages,
  hasConversationTurn,
  SKILL_FORK_PLACEHOLDER_RESULT,
} from "./builder.ts";
import { mcpDeclarationsForDef } from "./declarations.ts";
import { definitionForRun } from "./folder-trust.ts";
import { withLiveBrokerEffort } from "./live-effort.ts";
import { runForkLoopExternal } from "./loop.ts";
import {
  computeAllowedAgentTypes,
  resolveAllowSetForFork,
  resolveDefaultAllowSetForFork,
} from "./profile.ts";
import { authorizeForkSpawnRoute } from "./route-override.ts";
import { inheritedRouteRefusal, resolveSubagentRoutingForDispatch } from "./routing.ts";
import { skillMessagesForDef } from "./skill-messages.ts";
import { isRootAgentRun, nestedForkUnavailableMessage } from "./spawn-depth.ts";
import type {
  ForkInvocation,
  ForkSpec,
  SkillForkInvocation,
  SubagentInvocation,
  SubagentResult,
} from "./types.ts";

// A definition's `background: true` detaches the launch even when the env
// kill-switch turns the auto-background default off. Exported for direct
// regression coverage.
export function subagentLaunchDetaches(
  invocation: SubagentInvocation,
  def: Pick<SubagentDef, "background">,
): boolean {
  return invocation.runInBackground === true || def.background === true;
}

// Only detached named subagents lack a parent turn that can answer a prompt.
// Foreground launches must let otherwise-unruled asks bubble to the user.
export function shouldAvoidPermissionPromptsForSubagent(
  invocation: SubagentInvocation,
  def: Pick<SubagentDef, "background">,
): boolean {
  return subagentLaunchDetaches(invocation, def);
}

// An effort the caller named outranks the definition's and the parent's, settled
// against the model the agent actually runs on.
export function withEffortOverride(
  ctx: RequestContext,
  effort: SubagentInvocation["effortOverride"],
): RequestContext {
  if (effort === undefined) return ctx;
  return { ...ctx, effort: settleEffortForModel(ctx, effort) };
}

export async function dispatchSubagent(
  invocation: SubagentInvocation,
  ctx: RequestContext,
): Promise<SubagentResult> {
  const registered = getAgent(invocation.subagentType);
  if (!registered) {
    return {
      output: `unknown subagent_type: ${invocation.subagentType}`,
      isError: true,
    };
  }
  const def = definitionForRun(registered);
  const baseCtx = withLiveBrokerEffort(ctx);
  recordCodexRawReplayDiagnostic({
    event: "agent_route_start",
    subagentType: invocation.subagentType,
    sessionId: ctx.sessionId,
  });
  const resolvedOverride = await resolveSubagentRoutingForDispatch(baseCtx, def, invocation);
  recordCodexRawReplayDiagnostic({
    event: "agent_route_end",
    subagentType: invocation.subagentType,
    ok: resolvedOverride.ok,
    ...(resolvedOverride.ok
      ? { provider: resolvedOverride.ctx.provider, model: resolvedOverride.ctx.model }
      : { error: resolvedOverride.error }),
    sessionId: ctx.sessionId,
  });
  if (!resolvedOverride.ok) {
    return { output: resolvedOverride.error, isError: true };
  }
  const allowedAgentTypes = computeAllowedAgentTypes(def);
  const body = def.body.trim().length > 0 ? def.body : `You are the ${def.name} subagent.`;
  const detaches = subagentLaunchDetaches(invocation, def);
  const shouldAvoidPermissionPrompts = shouldAvoidPermissionPromptsForSubagent(invocation, def);
  if (detaches) {
    // Detaching records the launch receipt before the first fork event can arrive.
    if (invocation.forkId) setRoute(invocation.forkId, agentRunRoute(resolvedOverride.ctx));
    ctx.backgroundController?.signal();
  }

  const subCtx: RequestContext = {
    ...withEffortOverride(resolvedOverride.ctx, invocation.effortOverride),
    suppressThinkingSummary: true,
    agentType: invocation.subagentType,
    agentTypeIsBuiltin: registered.scope === "builtin",
  };
  const allowSet = resolveAllowSetForFork(def, "subagent", subCtx);
  const extraDeclarations = mcpDeclarationsForDef(def, allowSet);
  const { messages: skillMessages, warnings: setupWarnings } = skillMessagesForDef(def);
  recordCodexRawReplayDiagnostic({
    event: "agent_loop_start",
    subagentType: invocation.subagentType,
    provider: subCtx.provider,
    model: subCtx.model,
    sessionId: subCtx.sessionId,
  });
  return runForkLoopExternal({
    ctx: subCtx,
    name: def.name,
    body,
    allowSet,
    prompt: invocation.prompt,
    description: invocation.description,
    sink: ctx.eventSink,
    parentToolCallId: invocation.parentToolCallId,
    agentId: invocation.subagentType,
    ...(invocation.forkId !== undefined ? { forkId: invocation.forkId } : {}),
    extraDeclarations,
    skillMessages,
    ...(setupWarnings.length > 0 ? { setupWarnings } : {}),
    agentHooks: def.hooks ?? null,
    allowedAgentTypes,
    allowNestedAgents: true,
    ...(shouldAvoidPermissionPrompts ? { shouldAvoidPermissionPrompts: true } : {}),
    inlineMcpServers: def.mcpServers,
    ...(def.maxTurns !== undefined ? { maxTurns: def.maxTurns } : {}),
    ...((invocation.permissionMode ?? def.permissionMode)
      ? { permissionMode: invocation.permissionMode ?? def.permissionMode }
      : {}),
    ...(invocation.permissionMode === undefined && def.permissionMode !== undefined
      ? { permissionModeIsDefinitionPinned: true }
      : {}),
    ...(invocation.isolation !== undefined ? { isolation: invocation.isolation } : {}),
  });
}

export async function dispatchSkillFork(args: SkillForkInvocation): Promise<SubagentResult> {
  if (!isRootAgentRun(args.ctx)) {
    return { output: nestedForkUnavailableMessage, isError: true };
  }
  const refusal = await decideLaunchOnFreshQuota(
    () => inheritedRouteRefusal(args.ctx),
    args.ctx.abortSignal,
  );
  if (refusal !== null) return { output: refusal, isError: true };
  return runWithPermissionResolver(args.permissionResolver, () =>
    runForkLoopExternal(buildSkillForkSpec(args)),
  );
}

/**
 * The one place that decides what a skill's agent starts from. A skill that
 * asks for the conversation, run where there is one, becomes a fork of it: the
 * parent's system prompt, tools and messages, then the command and its
 * instructions as the last user message, so its first request reads the
 * parent's cached prefix. Every other skill starts from its instructions alone.
 */
export function buildSkillForkSpec(args: SkillForkInvocation): ForkSpec {
  const conversation = args.conversation ?? [];
  if (args.forkStart === "conversation" && hasConversationTurn(conversation)) {
    const fork = buildForkSpec(
      {
        directive: `${commandInvocationHeader({ name: args.name, args: args.args })}${args.body}`,
        name: args.name,
        parentToolCallId: args.parentToolCallId,
        ...(args.forkId !== undefined ? { forkId: args.forkId } : {}),
        openCallResult: SKILL_FORK_PLACEHOLDER_RESULT,
      },
      args.ctx,
      snapshotMessages([...conversation]) ?? [],
    );
    // The parent's tools stay declared for its cached prefix; a call outside
    // what a skill's agent may run is refused when it is made.
    return { ...fork, allowSet: skillAgentTools(args.ctx) };
  }
  return {
    ctx: { ...args.ctx, suppressThinkingSummary: true },
    name: args.name,
    body: args.body,
    allowSet: resolveDefaultAllowSetForFork("subagent", args.ctx),
    prompt: commandForkPrompt({ name: args.name, args: args.args }),
    sink: args.ctx.eventSink,
    parentToolCallId: args.parentToolCallId,
    agentId: args.name,
    ...(args.forkId !== undefined ? { forkId: args.forkId } : {}),
  };
}

/** What a skill's agent may run: an agent's tools, without spawning agents of its own. */
function skillAgentTools(ctx: RequestContext): Set<string> {
  const tools = resolveDefaultAllowSetForFork("subagent", ctx);
  tools.delete("Agent");
  return tools;
}

export async function dispatchFork(
  invocation: ForkInvocation,
  ctx: RequestContext,
): Promise<SubagentResult> {
  if (!isRootAgentRun(ctx)) {
    return { output: nestedForkUnavailableMessage, isError: true };
  }
  const parent: readonly import("@/kernel/std/types/message.ts").Message[] =
    ctx.parentMessages ?? [];
  if (parent.length === 0) {
    return {
      output:
        "fork unavailable: parent context not threaded. Provide a `subagent_type` to spawn a fresh agent instead.",
      isError: true,
    };
  }
  // The route is settled before anything is spawned, so the quota refusal, the
  // approval prompt, and the pin all name the route the fork actually runs.
  const authorized = await authorizeForkSpawnRoute(invocation.route, ctx);
  if (!authorized.ok) return { output: authorized.error, isError: true };
  const refusal = await decideLaunchOnFreshQuota(
    () => inheritedRouteRefusal(authorized.ctx),
    authorized.ctx.abortSignal,
  );
  if (refusal !== null) return { output: refusal, isError: true };
  if (invocation.runInBackground === true) {
    if (invocation.forkId) setRoute(invocation.forkId, agentRunRoute(authorized.ctx));
    ctx.backgroundController?.signal();
  }
  return runForkLoopExternal(buildForkSpec(invocation, authorized.ctx, parent));
}

// Pure spec construction, split out from dispatchFork so the
// shouldAvoidPermissionPrompts omission (AGENT-PERM-002) is directly
// unit-testable without exercising runForkLoopExternal.
export function buildForkSpec(
  invocation: ForkInvocation,
  ctx: RequestContext,
  parent: readonly import("@/kernel/std/types/message.ts").Message[],
): ForkSpec {
  const initialMessages = assembleForkMessages(
    invocation.directive,
    parent,
    invocation.openCallResult,
  );
  const forkName = invocation.name && invocation.name.length > 0 ? invocation.name : "fork";
  const forkCtx = withLiveBrokerEffort(ctx);
  return {
    ctx: {
      ...forkCtx,
      suppressThinkingSummary: true,
    },
    name: forkName,
    body: "",
    allowSet: null,
    prompt: invocation.directive,
    ...(invocation.description !== undefined ? { description: invocation.description } : {}),
    sink: ctx.eventSink,
    parentToolCallId: invocation.parentToolCallId,
    agentId: forkName,
    ...(invocation.forkId !== undefined ? { forkId: invocation.forkId } : {}),
    initialMessages,
    inheritParentTurn: true,
    // Forks always keep a parent turn that can answer a prompt (see
    // fork/types.ts's `shouldAvoidPermissionPrompts` doc), so backgrounding a
    // fork only detaches its UI — it must still bubble asks rather than
    // auto-deny at permission-resolution.ts, using the `bubble`
    // FORK_AGENT permission mode.
    ...(invocation.permissionMode !== undefined
      ? { permissionMode: invocation.permissionMode }
      : {}),
    ...(invocation.isolation !== undefined ? { isolation: invocation.isolation } : {}),
  };
}
