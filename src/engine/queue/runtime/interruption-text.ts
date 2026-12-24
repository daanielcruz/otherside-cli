export const INTERRUPT_MESSAGE = "[Request interrupted by user]";
/**
 * The marker as the conversation keeps it. Input always follows it on a line of its
 * own, so the marker carries its own break.
 */
export const INTERRUPT_MARKER = `${INTERRUPT_MESSAGE}\n`;
export const TOOL_INTERRUPT_MESSAGE = "[Request interrupted by user for tool use]";
/** What a tool call the user interrupted returns in place of its result. */
export const TOOL_RESULT_INTERRUPTED = "Interrupted by user";
export const INTERRUPTED_FEEDBACK = "Interrupted · What should Otherside do instead?";

/**
 * Text that is the interruption marker itself, with or without its break. Text
 * that only quotes it (a command printing a transcript, a summary retelling one)
 * is that text, not a stop.
 */
export function isInterruptionMessage(text: string): boolean {
  const marker = text.trimEnd();
  return marker === INTERRUPT_MESSAGE || marker === TOOL_INTERRUPT_MESSAGE;
}

/** A tool result the user's interruption produced rather than the tool. */
export function isInterruptedToolResult(text: string): boolean {
  return text === TOOL_RESULT_INTERRUPTED || isInterruptionMessage(text);
}
