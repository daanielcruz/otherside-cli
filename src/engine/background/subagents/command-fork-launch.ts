/**
 * How a command's background fork is recorded in the conversation. The visible
 * line tells the user where the work went and which agent id it runs as; the
 * marker, which only the model reads, carries that id and the command it runs,
 * so the model can tell the work apart from its own and a resumed session can
 * recognise the fork's completion.
 */

const LAUNCH_TAG = "command-fork-launch";
const LAUNCH_RE = new RegExp(`<${LAUNCH_TAG}>([^<]*)</${LAUNCH_TAG}>`);

export interface CommandForkLaunchRecord {
  agentId: string;
  name: string;
  description: string;
}

type LaunchIdentity = Pick<CommandForkLaunchRecord, "agentId" | "name">;

/** The command's output line: which agent it became and where its result will land. */
export function commandForkLaunchText(launch: LaunchIdentity): string {
  return [
    `forked into a background agent · ${launch.name} (${launch.agentId})`,
    "track it in the agents panel (↓ to manage) · its result lands here when it completes",
  ].join("\n");
}

/** What the model reads when it ran the command itself through the Skill tool. */
export function skillForkLaunchResult(launch: CommandForkLaunchRecord): string {
  return [
    `Skill "${launch.name}" launched (forked execution, running in the background) as agent ${launch.agentId}.`,
    "Its result arrives as a task notification when it completes. Until then, do not run the skill again or do its work yourself.",
    commandForkLaunchMarker(launch),
  ].join("\n\n");
}

/** The user's refusal when the command's fork is still running. */
export function commandForkBusyText(running: LaunchIdentity): string {
  return `/${running.name} is already running in the background as agent ${running.agentId} — wait for its result, or stop it in the agents panel (↓ to manage)`;
}

/** The model's refusal when the skill's fork is still running. */
export function skillForkBusyResult(running: LaunchIdentity): string {
  return `Skill "${running.name}" is already running in the background as agent ${running.agentId}; a second run was not started. Its result arrives as a task notification when it completes — wait for it, or stop agent ${running.agentId} with TaskStop before running the skill again.`;
}

export function commandForkLaunchMarker(launch: CommandForkLaunchRecord): string {
  // `<` travels as a JSON escape, so a description can never close the tag early.
  const payload = JSON.stringify(launch).replaceAll("<", "\\u003c");
  return `<${LAUNCH_TAG}>${payload}</${LAUNCH_TAG}>`;
}

/** The launch a record or tool result carries, wherever in it the marker sits. */
export function readCommandForkLaunch(content: string): CommandForkLaunchRecord | null {
  const match = content.match(LAUNCH_RE);
  if (match?.[1] === undefined) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[1]);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { agentId, name, description } = parsed as Record<string, unknown>;
  if (typeof agentId !== "string" || agentId.length === 0) return null;
  if (typeof name !== "string" || name.length === 0) return null;
  return { agentId, name, description: typeof description === "string" ? description : "" };
}
