import { backgroundWorkForHooks } from "@/engine/background/hook-background-work.ts";
import type { Session } from "@/engine/session/index.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import type { HookInputBase, StopCtx } from "@/kernel/hooks/events.ts";
import { lastAssistantText } from "@/kernel/std/types/message.ts";
import { permissionModeToWire } from "@/kernel/std/types/permission-mode.ts";
import type { AgentDeps } from "./turn/types.ts";

/** The session, transcript and working directory a session's hooks are told they run in. */
export function sessionHookInput(
  session: Pick<Session, "id" | "cwd" | "storageCwd">,
): HookInputBase {
  return {
    sessionId: session.id,
    transcriptPath: sessionPathForCwd(session.storageCwd, session.id),
    cwd: session.cwd,
  };
}

/** What a Stop hook receives at the end of the session's turn. */
export function stopHookInput(
  deps: Pick<AgentDeps, "session" | "broker">,
  stopHookActive: boolean,
): StopCtx {
  const lastAssistantMessage = lastAssistantText(deps.session.messages);
  return {
    ...sessionHookInput(deps.session),
    permissionMode: permissionModeToWire(deps.broker.read().permissionMode),
    stopHookActive,
    ...(lastAssistantMessage !== undefined ? { lastAssistantMessage } : {}),
    ...backgroundWorkForHooks(deps.session.id),
  };
}
