import type { SlashCommand } from "@/commands/catalog.ts";
import type { PendingChange, SlashContext, SlashResult } from "@/commands/types.ts";
import { recordGoalCommand } from "@/engine/queue/runtime.ts";

export async function handleGoal(
  cmd: SlashCommand,
  args: string,
  ctx: SlashContext,
): Promise<SlashResult> {
  if (args.trim() === "") {
    ctx.openOverlay(cmd.name);
    return { kind: "panel", command: cmd };
  }
  const result = await recordGoalCommand(ctx.session, args);
  const change: PendingChange = {
    kind: "set_goal",
    condition: result.event?.condition ?? args,
  };
  return {
    kind: "anchor",
    command: cmd,
    feedback: result.feedback,
    ...(result.event ? { goalEvent: result.event } : {}),
    // A new goal hands the model its directive and starts it working.
    ...(result.metaMessage ? { metaMessages: [result.metaMessage], shouldQuery: true } : {}),
    pendingChange: change,
  };
}
