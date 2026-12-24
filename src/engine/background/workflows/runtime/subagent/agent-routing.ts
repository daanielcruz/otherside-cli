import { exhaustedProviderLaunchError } from "@/engine/model/facts/model-pin.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { readAgentOptions } from "./agent-options.ts";
import type { WorkflowAgentModelContextDetail } from "./bridge-contract.ts";

/** A pin on another provider is open to a step only while Multi-provider is on. */
export function workflowRouteOptionError(
  ctx: RequestContext,
  opts: Pick<ReturnType<typeof readAgentOptions>, "provider">,
): string | undefined {
  if (ctx.multiProvider !== true && opts.provider !== undefined) {
    return "InputValidationError: `provider` is unavailable when orchestration is disabled. Use `model` with the active provider.";
  }
  return undefined;
}

/** An agent that names no route inherits its parent's, when that route can take the launch. */
export function resolveWorkflowAgentModelContextDetailed(
  ctx: RequestContext,
): WorkflowAgentModelContextDetail {
  const error = exhaustedProviderLaunchError(ctx.provider, ctx.provider, ctx.model, ctx);
  return error === null ? { ok: true, ctx } : { ok: false, ctx, error };
}
