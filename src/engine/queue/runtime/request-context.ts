import { defaultEffortForModel, effortLevelsForModel } from "@/engine/model/catalog.ts";
import { endConversation } from "@/engine/session/conversation-end.ts";
import { attachSessionWorktreeHost } from "@/engine/session/worktree.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { AgentDeps } from "./turn/types.ts";

export function makeRequestContext(
  deps: AgentDeps,
  turnId?: string,
  promptPosition?: PromptPosition,
): RequestContext {
  // Keep the live Session bound so enter/exit can mutate active cwd without process.chdir.
  attachSessionWorktreeHost(deps.session);
  const state = deps.broker.read();
  const wt = deps.session.worktree;
  const showThinkingSummaries = deps.config.showThinkingSummaries ?? true;
  const ctx: RequestContext = {
    ...(deps.session.clientContext !== undefined
      ? { clientContext: deps.session.clientContext }
      : {}),
    ...(deps.sessionMcpInstructions ? { sessionMcpInstructions: deps.sessionMcpInstructions } : {}),
    provider: state.provider,
    model: state.model,
    effort: state.effort,
    fastMode: state.fastMode,
    ...(deps.config.xaiSearch ? { xaiSearch: deps.config.xaiSearch } : {}),
    permissionMode: state.permissionMode,
    showThinkingSummaries,
    // Summaries off hides thinking on every provider through the same field
    // subagent spawns use; translators keep only their own wire mechanics.
    ...(showThinkingSummaries ? {} : { suppressThinkingSummary: true }),
    multiProvider: state.multiProvider,
    sessionId: deps.session.id,
    historyOrigin: deps.session.historyOrigin,
    endConversation: () => endConversation(deps.session),
    // Active cwd (may be a session worktree path). Transcripts key on storageCwd.
    cwd: deps.session.cwd,
    additionalWorkingDirectories: deps.session.additionalWorkingDirectories,
    broker: deps.broker,
    ...(turnId !== undefined ? { turnId } : {}),
    ...(promptPosition !== undefined ? { promptPosition } : {}),
    ...(deps.session.toolOutputArchive !== undefined
      ? { toolOutputArchive: deps.session.toolOutputArchive }
      : {}),
    ...(wt != null
      ? {
          originalCwd: wt.originalCwd,
          worktreeRoot: wt.activePath,
        }
      : {}),
  };
  if (
    ctx.effort !== null &&
    !effortLevelsForModel({ provider: ctx.provider, model: ctx.model }).includes(ctx.effort)
  ) {
    ctx.effort = defaultEffortForModel({ provider: ctx.provider, model: ctx.model });
  }
  return ctx;
}
