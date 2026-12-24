import { uuidv4 } from "@/kernel/std/id.ts";
import type { PromptPosition, TurnOrigin } from "@/kernel/std/types/prompt-position.ts";

interface SessionCounts {
  prompts: number;
  turns: number;
}

/** The counts behind each session's prompt positions, kept for the life of the process. */
const countsBySession = new Map<string, SessionCounts>();

/**
 * Opens a turn's position. A turn the person typed counts a new prompt; one
 * opened by notifications keeps the prompt count of the prompt it follows.
 */
export function openPromptPosition(sessionId: string, origin: TurnOrigin): PromptPosition {
  const counts = countsBySession.get(sessionId) ?? { prompts: 0, turns: 0 };
  if (origin === "human") counts.prompts += 1;
  counts.turns += 1;
  countsBySession.set(sessionId, counts);
  return {
    promptId: uuidv4(),
    origin,
    promptIndex: counts.prompts,
    turnIndex: counts.turns,
  };
}

/** Starts a session's counts over, as a cleared or replaced session does. */
export function forgetPromptPositions(sessionId: string): void {
  countsBySession.delete(sessionId);
}
