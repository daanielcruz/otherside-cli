import { addressedParty } from "@/engine/agents/agent-message.ts";
import { MAIN_ADDRESS, resolveAgentId } from "@/engine/agents/inbox.ts";
import {
  type BackgroundTask,
  get as getBackgroundTask,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import {
  type AgentMessageAddressing,
  type AgentMessageParty,
  MAIN_PARTY,
} from "@/kernel/std/types/agent-message.ts";

/**
 * Who wrote a message and whom it reached, resolved while both ends are live: the
 * main conversation by its address or session id, an agent by the task it runs.
 * An address no task answers for stays an agent known only by its id.
 */
export function agentMessageAddressing(message: {
  from?: string | undefined;
  to: string;
  replyTo?: string | undefined;
}): AgentMessageAddressing {
  return {
    from: resolvedParty(message.from),
    to: resolvedParty(message.to),
    ...(message.replyTo !== undefined ? { replyTo: message.replyTo } : {}),
  };
}

function resolvedParty(address: string | undefined): AgentMessageParty {
  if (address === undefined) return addressedParty(address);
  if (address === MAIN_ADDRESS || address === resolveAgentId(MAIN_ADDRESS)) return MAIN_PARTY;
  const task = agentTask(address);
  if (task === undefined) return addressedParty(address);
  const agentType = task.agentId || task.agentName;
  return {
    kind: "agent",
    id: address,
    ...(agentType ? { agentType } : {}),
    ...(task.description ? { description: task.description } : {}),
  };
}

// An agent's address is its fork id, which is its task id unless the fork minted its own.
function agentTask(address: string): BackgroundTask | undefined {
  const direct = getBackgroundTask(address);
  if (direct?.kind === "agent") return direct;
  return listBackgroundTasks().find((task) => task.kind === "agent" && task.forkId === address);
}
