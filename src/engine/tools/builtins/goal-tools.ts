import { getActiveGoal, goalSetThisTurnUnchecked, pauseActiveGoal } from "@/engine/queue/state.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import GetGoalSchema from "@/harness/tools/GetGoal/tool.json" with { type: "json" };
import PauseGoalSchema from "@/harness/tools/PauseGoal/tool.json" with { type: "json" };
import { goalToolsEnabled } from "@/kernel/config/goal-tools.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** Control and format characters a reason could hide behind; none of them shows. */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;

function refused(callId: string, content: string): ToolResult {
  return { tool_use_id: callId, content, is_error: true };
}

/** Why this conversation cannot use the goal tools, or nothing when it can. */
function unavailableReason(toolName: string, ctx: RequestContext): string | undefined {
  if (ctx.agentId !== undefined || ctx.isForkChild === true) {
    return `${toolName} cannot be used in agent contexts`;
  }
  if (!goalToolsEnabled()) {
    return `${toolName} is only available in interactive sessions, and only while goal tools are on.`;
  }
  return undefined;
}

export const PauseGoal: ToolHandler = {
  schema: PauseGoalSchema,
  isConcurrencySafe: false,
  isPermissionFree: () => true,
  async run(call, ctx) {
    const unavailable = unavailableReason(PauseGoalSchema.name, ctx);
    if (unavailable !== undefined) return refused(call.id, unavailable);
    const goal = getActiveGoal(ctx.sessionId);
    if (goal === undefined) {
      return refused(call.id, "No session goal is active, so there is nothing to pause.");
    }
    if (goal.paused !== undefined) return refused(call.id, "The goal is already paused.");
    if (goalSetThisTurnUnchecked(ctx.sessionId, goal)) {
      return refused(
        call.id,
        `The goal was set during this turn and has not been checked yet, so it was not paused. ${GetGoalSchema.name} shows it.`,
      );
    }
    const input = isRecord(call.input) ? call.input : {};
    const reason =
      typeof input.reason === "string" ? input.reason.replace(INVISIBLE_CHARACTERS, "").trim() : "";
    if (reason === "") {
      return refused(
        call.id,
        "The reason is empty once whitespace and invisible characters are removed. Give a visible reason.",
      );
    }
    pauseActiveGoal(ctx.sessionId, reason);
    return {
      tool_use_id: call.id,
      content:
        "The goal is paused. The stop check will not send you back until the user sends a message.",
    };
  },
};

export const GetGoal: ToolHandler = {
  schema: GetGoalSchema,
  isConcurrencySafe: true,
  isPermissionFree: () => true,
  async run(call, ctx) {
    const unavailable = unavailableReason(GetGoalSchema.name, ctx);
    if (unavailable !== undefined) return refused(call.id, unavailable);
    const goal = getActiveGoal(ctx.sessionId);
    if (goal === undefined) {
      return { tool_use_id: call.id, content: "No goal set with /goal is active." };
    }
    const lines = [`Session goal: ${goal.condition}`];
    if (goal.paused !== undefined) lines.push("It is paused until the user's next message.");
    if (goal.lastReason !== undefined) {
      lines.push(`The evaluator's last reason it isn't met: ${goal.lastReason}`);
    }
    return { tool_use_id: call.id, content: lines.join("\n") };
  },
};
