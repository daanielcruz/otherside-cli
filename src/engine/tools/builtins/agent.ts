import { recordCodexRawReplayDiagnostic } from "@/devtools/codex-raw-stream.ts";
import { dispatchFork, dispatchSubagent } from "@/engine/background/subagents/dispatcher.ts";
import { formatAgentResultContent } from "@/engine/background/subagents/fork/report.ts";
import { forkRouteFromSpawnInput } from "@/engine/background/subagents/fork/route-override.ts";
import {
  isRootAgentRun,
  nestedForkUnavailableMessage,
} from "@/engine/background/subagents/fork/spawn-depth.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { AgentSchema } from "@/engine/tools/dynamic/Agent.ts";
import { parseAgentInput } from "@/engine/tools/dynamic/agent-options.ts";
import { isAgentAutoBackgroundEnabled } from "@/kernel/config/agent-auto-background.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

function stripUnsupportedAgentCwd(input: unknown): unknown {
  if (input === null || typeof input !== "object" || Array.isArray(input) || !("cwd" in input)) {
    return input;
  }
  const { cwd: _cwd, ...rest } = input as Record<string, unknown>;
  return rest;
}

export const Agent: ToolHandler = {
  schema: {
    name: AgentSchema.name,
    description: AgentSchema.description,
    inputSchema: AgentSchema.inputSchema,
  },
  coerceInput: stripUnsupportedAgentCwd,
  isConcurrencySafe: true,
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    recordCodexRawReplayDiagnostic({
      event: "agent_run_start",
      toolCallId: call.id,
      input: call.input,
      sessionId: ctx.sessionId,
    });
    const {
      subagentType,
      description,
      prompt,
      runInBackground,
      model,
      provider,
      effort,
      isolation,
      validationError,
    } = parseAgentInput(call.input ?? {});
    if (validationError) {
      return {
        tool_use_id: call.id,
        content: `InputValidationError: ${validationError}`,
        is_error: true,
      };
    }
    if (!prompt) {
      return { tool_use_id: call.id, content: "missing `prompt`", is_error: true };
    }
    const isFork = subagentType !== null && subagentType.toLowerCase() === "fork";
    if (ctx.multiProvider !== true && provider !== undefined) {
      return {
        tool_use_id: call.id,
        content:
          "InputValidationError: `provider` is unavailable when orchestration is disabled. Use `model` with the active provider.",
        is_error: true,
      };
    }
    // "remote" is accepted on the wire; this build has no cloud
    // runner, so it resolves to local worktree isolation.
    const effectiveIsolation = isolation === "remote" ? "worktree" : isolation;

    const effectiveBackground = runInBackground || isAgentAutoBackgroundEnabled();
    const forkId = ctx.childTaskIdMap?.get(call.id) ?? ctx.bgTaskId;

    if (isFork) {
      if (!isRootAgentRun(ctx)) {
        return { tool_use_id: call.id, content: nestedForkUnavailableMessage, is_error: true };
      }
      // A fork route is a {provider, model} pair or nothing at all; the spawn
      // path owns the setting gate, the approval prompt, and the literal pin.
      const requestedRoute = forkRouteFromSpawnInput({ provider, model });
      if (!requestedRoute.ok) {
        return { tool_use_id: call.id, content: requestedRoute.error, is_error: true };
      }
      const result = await dispatchFork(
        {
          directive: prompt,
          ...(description !== undefined ? { description } : {}),
          runInBackground: effectiveBackground,
          parentToolCallId: call.id,
          ...(forkId !== undefined ? { forkId } : {}),
          ...(effectiveIsolation !== undefined ? { isolation: effectiveIsolation } : {}),
          ...(requestedRoute.route !== undefined ? { route: requestedRoute.route } : {}),
        },
        ctx,
      );
      return {
        tool_use_id: call.id,
        content: formatAgentResultContent(result),
        ...(result.isError ? { is_error: true } : {}),
      };
    }

    recordCodexRawReplayDiagnostic({
      event: "agent_dispatch_start",
      toolCallId: call.id,
      subagentType: subagentType ?? "general-purpose",
      model,
      provider,
      sessionId: ctx.sessionId,
    });
    const result = await dispatchSubagent(
      {
        subagentType: subagentType ?? "general-purpose",
        prompt,
        ...(description !== undefined ? { description } : {}),
        runInBackground: effectiveBackground,
        parentToolCallId: call.id,
        ...(forkId !== undefined ? { forkId } : {}),
        ...(model !== undefined ? { modelOverride: model } : {}),
        ...(provider !== undefined ? { providerOverride: provider } : {}),
        ...(effort !== undefined ? { effortOverride: effort } : {}),
        ...(effectiveIsolation !== undefined ? { isolation: effectiveIsolation } : {}),
      },
      ctx,
    );
    recordCodexRawReplayDiagnostic({
      event: "agent_dispatch_end",
      toolCallId: call.id,
      isError: result.isError === true,
      sessionId: ctx.sessionId,
    });
    return {
      tool_use_id: call.id,
      content: formatAgentResultContent(result),
      ...(result.isError ? { is_error: true } : {}),
    };
  },
};
