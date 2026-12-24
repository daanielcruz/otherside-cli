import type { PermissionResolver } from "@/engine/agents/agent-context.ts";
import { dispatchSkillFork } from "@/engine/background/subagents/dispatcher.ts";
import { listRunning } from "@/engine/background/tasks/background.ts";
import { slashCommandLine } from "@/engine/session/command-invocation.ts";
import type { SkillForkStart } from "@/engine/skills/registry.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { CommandForkLaunchRecord } from "./command-fork-launch.ts";
import { forkDescriptionFromDirective } from "./fork/derive-name.ts";
import { launchDetachedFork } from "./fork/detached.ts";

export interface CommandForkLaunch {
  commandName: string;
  args: string;
  /** The command's instructions, resolved when it was run. */
  body: string;
  /** What the command's agent starts from; absent means its instructions alone. */
  forkStart?: SkillForkStart | undefined;
  /** The conversation as it stood when the command was run. */
  conversation?: readonly Message[] | undefined;
  /** The session as it stood when the command was run, with no call's plumbing in it. */
  ctx: RequestContext;
  permissionResolver: PermissionResolver;
  /** The tool call that ran the command, when the model ran it; a typed command has none. */
  callId?: string;
}

export type CommandForkStart =
  | { started: true; launch: CommandForkLaunchRecord }
  | { started: false; running: Pick<CommandForkLaunchRecord, "agentId" | "name"> };

/**
 * Runs a `context: fork` command as a background agent labelled with the
 * command's name. It starts from exactly what the command carried when it was
 * run: its instructions, its arguments, the session's route and, for a command
 * that asks for it, the conversation up to that moment. Nothing the
 * conversation does afterwards reaches it, and its completion arrives the way
 * every background agent's does: as a task notification.
 *
 * One fork per command runs at a time: a second would race the first over the
 * same files, and the label could no longer say which run it means. While one
 * is live the command is refused and the running one is named instead.
 */
export function startCommandFork(launch: CommandForkLaunch): CommandForkStart {
  const { commandName, args, body, permissionResolver } = launch;
  const running = listRunning().find(
    (task) => task.kind === "agent" && task.commandName === commandName,
  );
  if (running !== undefined) {
    return { started: false, running: { agentId: running.id, name: commandName } };
  }
  const slashLine = slashCommandLine({ name: commandName, args });
  const description = forkDescriptionFromDirective(slashLine);
  const handle = launchDetachedFork({
    name: commandName,
    agentId: commandName,
    commandName,
    description,
    prompt: slashLine,
    parentToolCallId: launch.callId ?? `command-fork:${commandName}`,
    ctx: launch.ctx,
    run: (runCtx, forkId) =>
      dispatchSkillFork({
        ctx: runCtx,
        name: commandName,
        body,
        args,
        forkStart: launch.forkStart,
        conversation: launch.conversation,
        forkId,
        permissionResolver,
      }),
  });
  return { started: true, launch: { agentId: handle.agentId, name: commandName, description } };
}
