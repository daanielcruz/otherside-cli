import { type AssembledTurnSnapshot, getAssembledTurn } from "@/engine/translator/index.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { ForkSpec } from "./types.ts";

/**
 * The parent turn a fork carries on: the system prompt and tools the
 * session's last main request opened with. A fork takes it once, when it is
 * created, and keeps it with its spec, so neither the turns the parent takes
 * meanwhile nor a resume in another process changes what the fork sends.
 */
export function inheritedParentTurn(
  spec: ForkSpec,
  ctx: RequestContext,
): AssembledTurnSnapshot | undefined {
  if (spec.inheritParentTurn !== true) return undefined;
  return spec.parentTurn ?? getAssembledTurn(ctx.sessionId);
}

/**
 * Whether a fork's requests continue the parent's cached prefix: it carries
 * the parent turn and runs on the route that turn went to. Such a request
 * opens with the parent's system prompt, tools and thinking display.
 */
export function continuesParentPrefix(
  parentTurn: AssembledTurnSnapshot | undefined,
  ctx: Pick<RequestContext, "provider" | "model">,
): boolean {
  return (
    parentTurn !== undefined &&
    parentTurn.route.provider === ctx.provider &&
    parentTurn.route.model === ctx.model
  );
}

/**
 * The context a fork's request goes out with. One that continues the parent's
 * prefix shows thinking the way the session chose, rather than dropping the
 * summary as a fork otherwise does. Its own cache writes keep an agent's
 * default lifetime.
 */
export function forkRequestContext(
  ctx: RequestContext,
  carriesParentPrefix: boolean,
): RequestContext {
  if (!carriesParentPrefix) return { ...ctx };
  return { ...ctx, suppressThinkingSummary: ctx.showThinkingSummaries === false };
}
