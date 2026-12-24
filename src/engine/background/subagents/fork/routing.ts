import type { SubagentDef } from "@/engine/agents/registry.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import {
  availableModelsForProvider,
  findModel,
  settleEffortForModel,
} from "@/engine/model/catalog.ts";
import { decideLaunchOnFreshQuota } from "@/engine/model/facts/launch-quota.ts";
import { exhaustedProviderLaunchError, resolveModelPin } from "@/engine/model/facts/model-pin.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { SubagentInvocation } from "./types.ts";

type ToolRoutingResult = { ok: true; ctx: RequestContext } | { ok: false; error: string };

/**
 * A launch that inherits its parent's route must clear the same quota gate a pinned
 * one does — the provider does not care that the model id was never restated.
 * Returns the refusal to show, or null when the route can take the launch.
 */
export function inheritedRouteRefusal(ctx: RequestContext): string | null {
  return exhaustedProviderLaunchError(ctx.provider, ctx.provider, ctx.model, ctx);
}

export function resolveSubagentRoutingForDispatch(
  ctx: RequestContext,
  def: SubagentDef,
  invocation: SubagentInvocation,
): Promise<ToolRoutingResult> {
  return decideLaunchOnFreshQuota(
    () => resolveSubagentRouting(ctx, def, invocation),
    ctx.abortSignal,
  );
}

function resolveSubagentRouting(
  ctx: RequestContext,
  def: SubagentDef,
  invocation: SubagentInvocation,
): ToolRoutingResult {
  if (invocation.providerOverride !== undefined) {
    if (ctx.multiProvider !== true) {
      return {
        ok: false,
        error:
          "InputValidationError: `provider` is unavailable when orchestration is disabled. Use `model` with an active-provider model id.",
      };
    }
    if (invocation.modelOverride === undefined) {
      return {
        ok: false,
        error: "InputValidationError: `provider` requires `model` to name the pinned model.",
      };
    }
    const pin = resolveModelPin(
      invocation.providerOverride,
      invocation.modelOverride,
      ctx.provider,
      ctx,
    );
    if (!pin.ok) return pin;
    const route = { provider: pin.resolution.provider, model: pin.resolution.model };
    return { ok: true, ctx: { ...ctx, ...route, effort: settleEffortForModel(route, ctx.effort) } };
  }
  if (invocation.modelOverride !== undefined) {
    return resolveToolModelOverride(ctx, invocation.modelOverride);
  }
  return resolveAgentDefinitionModelOverride(ctx, def);
}

function resolveAgentDefinitionModelOverride(
  ctx: RequestContext,
  def: SubagentDef,
): ToolRoutingResult {
  const key = getProviderConfig(ctx.provider)?.provider.shortKey ?? ctx.provider;
  const override = def.model[key];
  if (!override) {
    const error = exhaustedProviderLaunchError(ctx.provider, ctx.provider, ctx.model, ctx);
    return error === null ? { ok: true, ctx } : { ok: false, error };
  }
  const resolved = resolveToolModelOverride(ctx, override.model);
  if (!resolved.ok) return resolved;
  if (!override.effort) return resolved;
  return {
    ok: true,
    ctx: {
      ...resolved.ctx,
      effort: override.effort as RequestContext["effort"],
    },
  };
}

export function resolveToolModelOverride(
  ctx: RequestContext,
  override: string | undefined,
): { ok: true; ctx: RequestContext } | { ok: false; error: string } {
  if (!override || override.length === 0) return { ok: true, ctx };
  const provider = providers.get(ctx.provider);
  const entry = findModel({ provider: ctx.provider, model: override });
  const inCatalog = entry !== undefined && entry.provider === ctx.provider;
  const custom = provider.allowsCustomModel();
  const model = inCatalog && entry !== undefined ? entry.id : override;
  const available = provider.modelAvailable(model, ctx);
  if ((!inCatalog && !custom) || !available) {
    return {
      ok: false,
      error: invalidModelOverrideError(override, ctx.provider),
    };
  }
  const quotaError = exhaustedProviderLaunchError(ctx.provider, ctx.provider, model, ctx);
  if (quotaError !== null) return { ok: false, error: quotaError };
  return {
    ok: true,
    ctx: {
      ...ctx,
      model,
      effort: settleEffortForModel({ provider: ctx.provider, model }, ctx.effort),
    },
  };
}

function invalidModelOverrideError(
  override: string,
  providerId: RequestContext["provider"],
): string {
  const available = availableModelsForProvider(providerId).map((m) => m.id);
  const roster =
    available.length > 0
      ? ` Available model ids for "${providerId}": ${available.join(", ")}.`
      : providers.get(providerId).allowsCustomModel()
        ? " No static model roster is available for this provider; use a model id exposed by the active provider."
        : ` No model overrides are currently available for "${providerId}".`;
  return `InputValidationError: model "${override}" is not available on active provider "${providerId}".${roster} Cross-provider model ids and unknown aliases are rejected. Use a model exposed by the active provider, or omit \`model\` to inherit the parent model.`;
}
