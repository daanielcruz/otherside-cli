import type { PermissionResolver } from "@/engine/agents/agent-context.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { hasConversationTurn } from "./builder.ts";
import { deriveForkName, forkDescriptionFromDirective } from "./derive-name.ts";
import { launchDetachedFork } from "./detached.ts";
import { dispatchFork } from "./spawn.ts";
import { isRootAgentRun } from "./spawn-depth.ts";

export interface SpawnForkFromDirectiveResult {
  agentId: string;
  name: string;
}

export const FORK_GLYPH = "⑂";

/**
 * Spawn a detached background fork that inherits the parent conversation.
 * Returns null when the host has no conversation turn to inherit.
 * The run is fire-and-forget: the caller gets `{ name, agentId }` immediately.
 */
export function launchForkFromDirective(
  directive: string,
  ctx: RequestContext,
  permissionResolver?: PermissionResolver,
): SpawnForkFromDirectiveResult | null {
  if (!isRootAgentRun(ctx)) return null;
  const parent = ctx.parentMessages ?? [];
  if (!hasConversationTurn(parent)) return null;

  const name = deriveForkName(directive);
  const description = forkDescriptionFromDirective(directive);
  return launchDetachedFork({
    name,
    agentId: "fork",
    description,
    prompt: directive,
    parentToolCallId: `slash-fork:${name}`,
    ctx,
    ...(permissionResolver !== undefined ? { permissionResolver } : {}),
    run: (runCtx, forkId) =>
      dispatchFork(
        {
          directive,
          description,
          name,
          runInBackground: true,
          forkId,
          parentToolCallId: `slash-fork:${name}`,
          permissionMode: ctx.permissionMode,
        },
        { ...runCtx, parentMessages: parent },
      ),
  });
}

export function formatForkSuccessFeedback(result: SpawnForkFromDirectiveResult): string {
  return [
    `forked into a background agent · ${result.name} (${result.agentId.slice(-4)})`,
    "it carries this conversation up to now and is already working · nothing here changes",
    "track it in the agents panel (↓ to manage) · its result lands here as a notification when it completes",
  ].join("\n");
}
