import { getPermissionProbe } from "@/engine/agents/agent-context.ts";
import { mayEditChangedFile, requiresRecordedRead } from "@/engine/model/facts/recorded-read.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export const FILE_NOT_READ_MESSAGE =
  "File has not been read yet. Read it first before writing to it.";
export const FILE_MODIFIED_SINCE_READ_MESSAGE =
  "File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.";

const READ_TOOL_NAME = "Read";
const READ_PROBE_CALL_ID = "read-requirement-probe";

/** Whether this agent has Read, and a Read of the path would run without anyone being asked. */
async function readRunsWithoutPrompt(ctx: RequestContext, filePath: string): Promise<boolean> {
  if (ctx.forkAllowSet != null && !ctx.forkAllowSet.has(READ_TOOL_NAME)) return false;
  const probe = getPermissionProbe();
  if (probe === undefined) return false;
  return probe({ id: READ_PROBE_CALL_ID, name: READ_TOOL_NAME, input: { file_path: filePath } });
}

/**
 * Whether a change may land on an existing file with no usable Read recorded
 * for it: only for a model that does not need one, and only when it could Read
 * the file without asking anyone.
 */
export async function mayChangeUnreadFile(ctx: RequestContext, filePath: string): Promise<boolean> {
  if (requiresRecordedRead(ctx.provider, ctx.model)) return false;
  return readRunsWithoutPrompt(ctx, filePath);
}

/**
 * Whether an edit that still applies cleanly may land on a file changed since
 * its Read: only for a model allowed to, and only when it could Read the file
 * again without asking anyone.
 */
export async function mayApplyToChangedFile(
  ctx: RequestContext,
  filePath: string,
): Promise<boolean> {
  if (!mayEditChangedFile(ctx.provider)) return false;
  return readRunsWithoutPrompt(ctx, filePath);
}
