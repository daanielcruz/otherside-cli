export const SHORT_RETURN_REPROMPT_MESSAGE =
  'Your previous message was too short to be useful to the calling agent. The caller ONLY sees your final assistant message — not your tool calls, intermediate reads, or working notes. Expand your response now into a complete, self-contained summary covering everything the caller asked for: findings, results, paths to any files you wrote, severity tallies if applicable. Do not respond with single words like "done". Write the full deliverable.';

export function isTooShortForReturn(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length < 80) return true;
  const lower = trimmed.toLowerCase();
  if (/^(done|ok|okay|finished|complete|completed)\.?$/i.test(trimmed)) return true;
  if (lower.split(/\s+/).length < 12) return true;
  return false;
}
