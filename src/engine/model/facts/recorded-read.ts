import { baseModelId } from "@/engine/model/facts/base-model-id.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

// Claude releases that edit or overwrite a file only after this conversation
// read it, whatever the permission rules allow.
const RECORDED_READ_CLAUDE_MODELS: ReadonlySet<string> = new Set([
  "claude-opus-4-6",
  "claude-haiku-4-5",
  "claude-opus-4-5",
  "claude-opus-4-1",
  "claude-opus-4-0",
  "claude-sonnet-4-5",
  "claude-sonnet-4-0",
  "claude-3-7-sonnet",
  "claude-3-5-sonnet",
  "claude-3-5-haiku",
]);

const CLAUDE_MODEL_PREFIX = "claude-";
const RELEASE_DATE_SUFFIX = /-\d{8}$/;
// The first release of these families carries no minor version in its id.
const UNVERSIONED_FIRST_RELEASES: ReadonlySet<string> = new Set([
  "claude-opus-4",
  "claude-sonnet-4",
]);

function claudeReleaseOf(model: string): string | null {
  const release = baseModelId(model).trim().toLowerCase().replace(RELEASE_DATE_SUFFIX, "");
  if (!release.startsWith(CLAUDE_MODEL_PREFIX)) return null;
  return UNVERSIONED_FIRST_RELEASES.has(release) ? `${release}-0` : release;
}

/**
 * Whether Edit and Write on an existing file need a Read recorded in this
 * conversation first. Only a current Claude release on a Claude route may
 * go without one; every other model, and any route not recognised as Claude,
 * keeps the requirement.
 */
export function requiresRecordedRead(
  provider: ProviderId | undefined,
  model: string | undefined,
): boolean {
  if (!isClaudeMessagesRoute(provider) || model === undefined) return true;
  const release = claudeReleaseOf(model);
  return release === null || RECORDED_READ_CLAUDE_MODELS.has(release);
}

/**
 * Whether an edit whose text still matches may land on a file that changed
 * since it was read. Any Claude route may; every other model reads it again.
 */
export function mayEditChangedFile(provider: ProviderId | undefined): boolean {
  return isClaudeMessagesRoute(provider);
}
