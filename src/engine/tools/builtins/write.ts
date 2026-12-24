import { existsSync, mkdirSync, statSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { createPatch } from "diff";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { WriteSchema } from "@/engine/tools/dynamic/Write.ts";
import { emitEnvBroadcast } from "@/kernel/channels/session-events.ts";
import { chmodIfPosix, renameReplaceSync } from "@/kernel/std/fs/secure-fs.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  recordFileMutationResult,
  snapshotBeforeFileMutation,
} from "@/kernel/storage/file-history.ts";
import { isNetworkSharePath, NETWORK_SHARE_PATH_ERROR } from "./path-guards.ts";
import {
  FILE_MODIFIED_SINCE_READ_MESSAGE,
  FILE_NOT_READ_MESSAGE,
  mayChangeUnreadFile,
} from "./read/requirement.ts";
import { changedSinceView, readScopeKey, readState, updateReadState } from "./read/state.ts";

interface WriteInput {
  file_path?: unknown;
  content?: unknown;
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

// Trailing dots and spaces fall away from a file name on some file systems.
const NOTEBOOK_PATH = /\.ipynb[. ]*$/i;

/**
 * Why an existing file may not be overwritten, or null when it may: it needs a
 * recorded Read that was not cut short at the token limit, and must not have
 * changed since. Only a model allowed to go without that Read may skip it, and
 * never for a notebook or a file it saw cut short.
 */
async function overwriteRefusal(
  ctx: RequestContext,
  scope: string,
  filePath: string,
  currentContent: string,
): Promise<string | null> {
  const recorded = readState(scope, filePath);
  if (recorded === undefined) {
    const mayOverwriteUnread =
      !NOTEBOOK_PATH.test(filePath) && (await mayChangeUnreadFile(ctx, filePath));
    return mayOverwriteUnread ? null : FILE_NOT_READ_MESSAGE;
  }
  if (recorded.partialView === true) return FILE_NOT_READ_MESSAGE;
  return changedSinceView(recorded, filePath, currentContent)
    ? FILE_MODIFIED_SINCE_READ_MESSAGE
    : null;
}

export const Write: ToolHandler = {
  schema: WriteSchema,
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as WriteInput;
    const filePath = typeof args.file_path === "string" ? args.file_path : null;
    const content = typeof args.content === "string" ? args.content : null;
    if (!filePath) return err(call.id, "missing or non-string `file_path`");
    if (content == null) return err(call.id, "missing or non-string `content`");
    if (isNetworkSharePath(filePath)) return err(call.id, NETWORK_SHARE_PATH_ERROR);
    if (!isAbsolute(filePath)) {
      return err(call.id, `\`file_path\` must be absolute: ${filePath}`);
    }

    const scope = readScopeKey(ctx);
    const parent = dirname(filePath);
    try {
      mkdirSync(parent, { recursive: true });
    } catch (e) {
      return err(call.id, `failed to create parent dirs: ${(e as Error).message}`);
    }

    const existed = existsSync(filePath);
    let priorContent = "";
    if (existed) {
      try {
        priorContent = await Bun.file(filePath).text();
      } catch {}
    }
    let priorMode: number | null = null;
    if (existed) {
      try {
        priorMode = statSync(filePath).mode & 0o777;
      } catch {}
      const refusal = await overwriteRefusal(ctx, scope, filePath, priorContent);
      if (refusal !== null) return err(call.id, refusal);
    }
    await snapshotBeforeFileMutation(ctx, filePath);

    const pid = process.pid;
    const nanos = process.hrtime.bigint().toString();
    const baseName = filePath.slice(parent.length + 1);
    const stagePath = join(parent, `${baseName}.otherside.${pid}.${nanos}.tmp`);

    try {
      if (existsSync(stagePath)) unlinkSync(stagePath);
    } catch {}

    try {
      await Bun.write(stagePath, content);
      chmodIfPosix(stagePath, priorMode ?? 0o644);
      renameReplaceSync(stagePath, filePath);
    } catch (e) {
      try {
        if (existsSync(stagePath)) unlinkSync(stagePath);
      } catch {}
      return err(call.id, `atomic write failed: ${(e as Error).message}`);
    }

    recordFileMutationResult(ctx, filePath);
    updateReadState(scope, filePath, content);

    const numLines = content.length === 0 ? 0 : content.split("\n").length;
    const fileName = basename(filePath);
    const diff = createPatch(fileName, priorContent, content, "", "", { context: 3 });

    emitEnvBroadcast(JSON.stringify({ op: "diff", path: filePath, diff, call_id: call.id }));

    return {
      tool_use_id: call.id,
      meta: {
        kind: "file_edit",
        path: filePath,
        oldText: existed ? priorContent : null,
        newText: content,
      },
      content: JSON.stringify({
        status: "ok",
        file_path: filePath,
        created: !existed,
        bytes_written: Buffer.byteLength(content, "utf8"),
        numLines,
        diff,
      }),
    };
  },
};
