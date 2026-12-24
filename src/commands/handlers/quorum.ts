import type { SlashCommand } from "@/commands/catalog.ts";
import type { SlashContext, SlashResult } from "@/commands/types.ts";
import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import {
  type QuorumRequest,
  quorumRequestError,
} from "@/engine/background/workflows/bundled/quorum-seats.ts";
import { availableModelListing } from "@/engine/model/facts/available-models.ts";
import { overlayStack } from "@/store/overlay-stack/index.ts";

/** What the setup panel opens with, and how it answers. */
export interface QuorumSetupProps {
  prompt: string;
  session?: SessionSignInRef;
  /** Called once: the assigned seats, or null when the user backs out. */
  onDone: (request: QuorumRequest | null) => void;
}

function feedback(cmd: SlashCommand, text: string): SlashResult {
  return { kind: "instant", command: cmd, feedback: text };
}

/**
 * /quorum <question>: the user sizes the quorum and assigns each seat in a panel,
 * then the quorum skill launches the workflow with exactly those seats. The
 * typed line stays the visible message; the assignment rides as its arguments.
 */
export async function handleQuorum(
  cmd: SlashCommand,
  args: string,
  ctx: SlashContext,
): Promise<SlashResult> {
  const prompt = args.trim();
  if (prompt.length === 0) return feedback(cmd, "Usage: /quorum <question>");
  const session: SessionSignInRef = { sessionId: ctx.session.id, cwd: ctx.session.storageCwd };
  if (availableModelListing(undefined, session).length === 0) {
    return feedback(cmd, "No logged-in provider has a model available for a quorum.");
  }

  const request = await new Promise<QuorumRequest | null>((resolve) => {
    const props: QuorumSetupProps = { prompt, session, onDone: resolve };
    overlayStack.open("quorum", props);
  });
  if (request === null) return feedback(cmd, "Quorum cancelled.");
  const error = quorumRequestError(request);
  if (error !== null) return feedback(cmd, error);
  return { kind: "skill", command: cmd, skillArgs: JSON.stringify(request) };
}
