/**
 * Tool descriptions name the channel the harness speaks through. A model that
 * receives that channel as mid-conversation system turns reads it as messages
 * from the system; any other model reads it as `<system-reminder>` tags. The
 * descriptions are written in the tag wording; each pair below is a phrase in
 * that wording and the same phrase in the system-turn wording.
 */
const SYSTEM_TURN_PHRASES: readonly (readonly [tagged: string, systemTurn: string])[] = [
  ["a system-reminder listing", "a listing from the system"],
  [
    "listed in <system-reminder> messages in the conversation",
    "listed in messages from the system in the conversation",
  ],
  [
    "Deferred tools appear by name in <system-reminder> messages.",
    "Deferred tools appear by name in a message from the system.",
  ],
  [
    "you'll see a system-reminder confirming it",
    "you'll see a message from the system confirming it",
  ],
  ["(a system-reminder confirms it)", "(a message from the system confirms it)"],
];

/** The description in the system-turn wording. */
export function inSystemTurnWording(description: string): string {
  return SYSTEM_TURN_PHRASES.reduce(
    (text, [tagged, systemTurn]) => text.replaceAll(tagged, systemTurn),
    description,
  );
}
