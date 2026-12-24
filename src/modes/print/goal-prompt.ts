import type { Agent } from "@/engine/queue/index.ts";
import { recordGoalCommand } from "@/engine/queue/runtime.ts";
import { GOAL_COMMAND_NAME } from "@/engine/queue/state.ts";
import { persistLocalCommand } from "@/engine/session/local-command.ts";

const GOAL_COMMAND = /^\/goal(?:\s+([\s\S]*))?$/;

/** How a print run opens: a turn with this input, or the reply a command gave on its own. */
export type PrintOpening = { kind: "turn"; input: string } | { kind: "reply"; text: string };

/**
 * A `/goal` prompt runs the command instead of reaching the model as text. A
 * condition sets the goal and its directive opens the turn, which keeps working
 * until the goal is met, paused or cleared; any other form of the command
 * answers with its own output.
 */
export async function openPrintPrompt(agent: Agent, prompt: string): Promise<PrintOpening> {
  const args = goalCommandArgs(prompt);
  if (args === null) return { kind: "turn", input: prompt };
  const session = agent.deps.session;
  const result = await recordGoalCommand(session, args);
  const { provider, model, permissionMode } = agent.deps.broker.read();
  await persistLocalCommand({
    session,
    commandName: GOAL_COMMAND_NAME,
    args,
    stdout: result.feedback,
    ...(result.metaMessage !== undefined ? { metaMessages: [result.metaMessage] } : {}),
    provider,
    model,
    permissionMode,
  });
  // The directive is already in the conversation, so the turn sends nothing new.
  if (result.metaMessage !== undefined) return { kind: "turn", input: "" };
  return { kind: "reply", text: result.feedback };
}

function goalCommandArgs(prompt: string): string | null {
  const match = GOAL_COMMAND.exec(prompt.trim());
  if (match === null) return null;
  return match[1] ?? "";
}
