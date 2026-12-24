/** What opened a turn: words the person typed, or notifications the session took in. */
export type TurnOrigin = "human" | "task_notification";

/**
 * Where a request stands in its session: the prompt that started its turn and
 * how many prompts and turns came before. Every request of a turn, its agents'
 * included, carries the same position.
 */
export interface PromptPosition {
  promptId: string;
  origin: TurnOrigin;
  /** Typed prompts so far in the session, this one included; starts at 1. */
  promptIndex: number;
  /** Turns so far in the session, this one included; starts at 1. */
  turnIndex: number;
}
