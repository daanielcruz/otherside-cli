import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import { pricingFor } from "@/engine/contract/pricing.ts";
import {
  holdMetaMessagesUntil,
  queueMetaMessages,
  withdrawMetaMessages,
} from "@/engine/queue/meta-messages.ts";
import { mainModelRequestFacts } from "@/engine/session/usage/model-request.ts";
import { ask } from "@/kernel/channels/permission.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import type { ModelSwitchCtx, ModelSwitchSource } from "@/kernel/hooks/events.ts";
import { fireConfiguredHooks, listHookEntries } from "@/kernel/hooks/handler.ts";
import { jsonObjectFromStdout, systemMessagesFromOutcomes } from "@/kernel/hooks/response.ts";
import { readHookSessionContext } from "@/kernel/hooks/session-context.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { Broker } from "@/store/app-store/broker.ts";

export function modelSwitchContext(
  from: ProviderModelRoute,
  to: ProviderModelRoute,
  source: ModelSwitchSource,
  requested: string | null,
): ModelSwitchCtx {
  const ambient = readHookSessionContext();
  const sessionId = ambient.sessionId ?? getActiveSessionId() ?? "";
  const request = mainModelRequestFacts(sessionId);
  const tokens = request?.contextTokens ?? 0;
  const rates = pricingFor(to.provider, to.model);
  const ttl = request?.cacheTtl ?? null;
  const multiplier = to.provider === "anthropic" ? (ttl === "1h" ? 2 : 1.25) : 1;
  return {
    from_model: from.model,
    to_model: to.model,
    requested_model: requested,
    source,
    context_tokens: tokens,
    prompt_cache_warm:
      request !== null &&
      ttl !== null &&
      Date.now() - request.at < (ttl === "1h" ? 3600000 : 300000),
    ...(ttl === null ? {} : { cache_ttl: ttl }),
    estimated_cache_write_usd:
      Math.round((tokens * (rates?.inputPerM ?? 0) * multiplier) / 100) / 10000,
    pricing: rates ? "catalog" : "default",
    sessionId: ambient.sessionId ?? getActiveSessionId() ?? "",
    ...(ambient.transcriptPath === undefined ? {} : { transcriptPath: ambient.transcriptPath }),
    cwd: ambient.cwd ?? process.cwd(),
  };
}

export async function approveProviderRoute(
  broker: Broker,
  to: ProviderModelRoute,
  options: { configurationChanged?: boolean } = {},
): Promise<void> {
  const before = broker.read();
  if (!options.configurationChanged && before.provider === to.provider && before.model === to.model)
    return;
  const pending = authorizeModelSwitch(modelSwitchContext(before, to, "picker", to.model));
  if (!pending) return;
  const reason = await pending;
  if (reason) throw new Error(reason);
  if (broker.read() !== before) throw new Error("Model switch superseded");
}

/** Undefined keeps the no-hook route synchronous. A hook verdict precedes the commit. */
export function authorizeModelSwitch(
  context: ModelSwitchCtx,
): Promise<string | undefined> | undefined {
  const config = resolveConfig(context.cwd ?? process.cwd());
  if ((config.hooks?.preModelSwitch?.length ?? 0) + listHookEntries("preModelSwitch").length === 0)
    return undefined;
  return fireConfiguredHooks(config, "preModelSwitch", {
    kind: "preModelSwitch",
    ctx: context,
  }).then(async (outcomes) => {
    let asks = false;
    let reason = "Switch models?";
    for (const outcome of outcomes) {
      if (outcome.kind === "timeout" || outcome.kind === "spawn_failed")
        return "PreModelSwitch hook did not answer";
      if (outcome.kind === "prompt_blocked") return outcome.reason;
      if (outcome.kind === "non_zero_exit" && outcome.code === 2)
        return outcome.stderr || "Model switch blocked by a hook";
      if (outcome.kind !== "ok") continue;
      const json = jsonObjectFromStdout(outcome.stdout);
      if (json?.decision === "block")
        return typeof json.reason === "string" ? json.reason : "Model switch blocked by a hook";
      const output = json?.hookSpecificOutput;
      if (typeof output !== "object" || output === null || !("permissionDecision" in output))
        continue;
      if (output.permissionDecision === "deny") {
        return "permissionDecisionReason" in output &&
          typeof output.permissionDecisionReason === "string"
          ? output.permissionDecisionReason
          : "Model switch blocked by a hook";
      }
      if (output.permissionDecision === "ask") {
        asks = true;
        if (
          "permissionDecisionReason" in output &&
          typeof output.permissionDecisionReason === "string"
        )
          reason = output.permissionDecisionReason;
      }
    }
    if (!asks) return undefined;
    const answer = await ask({
      toolName: "ModelSwitch",
      argsPreview: `${context.from_model} → ${context.to_model}`,
      rule: null,
      reason,
    });
    return answer.decision === "allow" ? undefined : "Model switch cancelled";
  });
}

export function startModelSwitchSubscriber(broker: Broker): () => void {
  let previous = broker.read();
  let generation = 0;
  let disposed = false;
  const stopRoute = broker.subscribeRoute((next, source, requested) => {
    const before = previous;
    previous = next;
    if (before.provider === next.provider && before.model === next.model) return;
    const ticket = ++generation;
    const context = modelSwitchContext(before, next, source, requested);
    const sessionId = context.sessionId ?? "";
    withdrawMetaMessages(sessionId, "model-switch");
    const run = fireConfiguredHooks(
      resolveConfig(context.cwd ?? process.cwd()),
      "postModelSwitch",
      {
        kind: "postModelSwitch",
        ctx: context,
      },
    )
      .then((outcomes) => {
        // A result for an abandoned model must not enter the current conversation.
        if (
          disposed ||
          ticket !== generation ||
          (readHookSessionContext().sessionId ?? getActiveSessionId() ?? "") !== sessionId ||
          broker.read().model !== next.model ||
          broker.read().provider !== next.provider
        )
          return;
        const messages = systemMessagesFromOutcomes(outcomes);
        for (const outcome of outcomes) {
          if (outcome.kind !== "ok" || !outcome.stdout.trim()) continue;
          const json = jsonObjectFromStdout(outcome.stdout);
          if (!json) {
            messages.push(outcome.stdout.trim());
            continue;
          }
          const output = json.hookSpecificOutput;
          if (
            typeof output === "object" &&
            output !== null &&
            "additionalContext" in output &&
            typeof output.additionalContext === "string"
          )
            messages.push(output.additionalContext);
        }
        queueMetaMessages(sessionId, "model-switch", [...new Set(messages)]);
      })
      .catch(() => {});
    holdMetaMessagesUntil(sessionId, run);
  });
  return () => {
    disposed = true;
    stopRoute();
  };
}
