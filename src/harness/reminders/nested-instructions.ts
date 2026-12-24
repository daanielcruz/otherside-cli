const OPENING = "<system-reminder>\nContents of ";
const CLOSING = "\n</system-reminder>";
const PATH_END = ":\n\n";

/** How an instruction file a Read pulled in reaches the model, beside the results of that turn. */
export function nestedInstructionsReminder(path: string, content: string): string {
  return `${OPENING}${path}${PATH_END}${content}${CLOSING}`;
}

/** The instruction file a reminder carries, or null for any other text. */
export function nestedInstructionsPath(text: string): string | null {
  if (!text.startsWith(OPENING) || !text.endsWith(CLOSING)) return null;
  const end = text.indexOf(PATH_END, OPENING.length);
  return end === -1 ? null : text.slice(OPENING.length, end);
}
