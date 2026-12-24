import { isGlm54, modelKeepsThinkingOn } from "@/engine/model/facts/model-family.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const deviceId = uuidv4();
const GLM_MAX_OUTPUT_TOKENS = 64_000;
const GLM_LONG_OUTPUT_TOKENS = 128_000;
const GLM_THINKING_BUDGET_TOKENS = 32_000;
const GLM_TURBO_THINKING_BUDGET_TOKENS = 1024;

export function wireModelId(modelBase: string): string {
  if (modelBase === "glm-5-turbo") return "GLM-5-Turbo";
  return modelBase.replace(/^glm/, "GLM");
}

function thinkingBudgetTokens(modelBase: string): number {
  if (modelBase === "glm-5-turbo") return GLM_TURBO_THINKING_BUDGET_TOKENS;
  return GLM_THINKING_BUDGET_TOKENS;
}

function supportsEffort(modelBase: string): boolean {
  return modelBase !== "glm-5-turbo";
}

export interface ZaiEnvelopeDeps {
  ctx: RequestContext;
  modelBase: string;
  wireSystem: unknown;
  wireMessages: unknown;
  tools: unknown[];
}

export function buildZaiEnvelope(deps: ZaiEnvelopeDeps): Record<string, unknown> {
  const { ctx, modelBase, wireSystem, wireMessages, tools } = deps;
  const body: Record<string, unknown> = {
    model: wireModelId(modelBase),
    max_tokens: modelKeepsThinkingOn(modelBase) ? GLM_LONG_OUTPUT_TOKENS : GLM_MAX_OUTPUT_TOKENS,
    metadata: {
      user_id: JSON.stringify({ device_id: deviceId, account_uuid: "", session_id: ctx.sessionId }),
    },
  };
  const thinkingEnabled = ctx.disableThinking !== true || modelKeepsThinkingOn(modelBase);
  if (wireSystem) body.system = wireSystem;
  body.messages = wireMessages;
  if (tools && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = { type: "auto" };
  }
  body.stream = true;
  if (!thinkingEnabled) body.thinking = { type: "disabled" };
  else if (isGlm54(modelBase)) body.thinking = { type: "enabled" };
  else body.thinking = { type: "enabled", budget_tokens: thinkingBudgetTokens(modelBase) };
  if (thinkingEnabled && supportsEffort(modelBase)) {
    body.output_config = { effort: ctx.effort ?? "max" };
  }
  return body;
}
