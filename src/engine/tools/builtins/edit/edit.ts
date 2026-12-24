import { existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";
import { createPatch } from "diff";
import {
  isNetworkSharePath,
  NETWORK_SHARE_PATH_ERROR,
} from "@/engine/tools/builtins/path-guards.ts";
import {
  FILE_MODIFIED_SINCE_READ_MESSAGE,
  FILE_NOT_READ_MESSAGE,
  mayApplyToChangedFile,
  mayChangeUnreadFile,
} from "@/engine/tools/builtins/read/requirement.ts";
import {
  changedSinceView,
  readScopeKey,
  readState,
  recordFileView,
} from "@/engine/tools/builtins/read/state.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { filePathSegment } from "@/engine/tools/contract.ts";
import EditSchema from "@/harness/tools/Edit/tool.json" with { type: "json" };
import { emitEnvBroadcast } from "@/kernel/channels/session-events.ts";
import { chmodIfPosix } from "@/kernel/std/fs/secure-fs.ts";
import { applyLineEndings, detectLineEndings } from "@/kernel/std/text/line-endings.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  recordFileMutationResult,
  snapshotBeforeFileMutation,
} from "@/kernel/storage/file-history.ts";
import { normalizeEditStrings } from "./string-normalize.ts";

interface EditInput {
  file_path?: unknown;
  old_string?: unknown;
  new_string?: unknown;
  replace_all?: unknown;
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

function countCharMatches(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let idx = 0;
  while (true) {
    const found = haystack.indexOf(needle, idx);
    if (found === -1) break;
    count++;
    idx = found + needle.length;
  }
  return count;
}

function replaceFirst(haystack: string, needle: string, replacement: string): string {
  const idx = haystack.indexOf(needle);
  if (idx === -1) return haystack;
  return haystack.slice(0, idx) + replacement + haystack.slice(idx + needle.length);
}

function replaceAll(haystack: string, needle: string, replacement: string): string {
  return haystack.split(needle).join(replacement);
}

// An empty old_string stands for the whole of an empty or missing file.
function editedContent(
  contents: string,
  oldString: string,
  newString: string,
  replaceAllFlag: boolean,
): string {
  if (oldString === "") return newString;
  return replaceAllFlag
    ? replaceAll(contents, oldString, newString)
    : replaceFirst(contents, oldString, newString);
}

const STALE_EDIT_NOTE =
  "The file had changed on disk since you last read it. The edit applied cleanly, but the file holds other changes you have not seen; Read it before edits that depend on the surrounding content.";

function isReplaceAll(value: unknown): boolean {
  return value === true || value === "true";
}

export function editToolDescription(opts: { lean?: boolean } = {}): string {
  return opts.lean ? EditSchema.description.lean : EditSchema.description.full;
}

export const Edit: ToolHandler = {
  schema: {
    name: EditSchema.name,
    description: editToolDescription({ lean: true }),
    inputSchema: EditSchema.inputSchema,
  },
  render: {
    userFacingLabel(input) {
      const obj = (input ?? {}) as Record<string, unknown>;
      if (typeof obj.old_string === "string" && obj.old_string === "") return "Create";
      return "Update";
    },
    summarizeArgSegments(input) {
      const obj = (input ?? {}) as Record<string, unknown>;
      const fp = typeof obj.file_path === "string" ? obj.file_path : "";
      return fp.length > 0 ? [filePathSegment(fp)] : [];
    },
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as EditInput;
    const filePath = typeof args.file_path === "string" ? args.file_path : null;
    const oldString = typeof args.old_string === "string" ? args.old_string : null;
    const newString = typeof args.new_string === "string" ? args.new_string : null;
    const replaceAllFlag = isReplaceAll(args.replace_all);

    if (!filePath) return err(call.id, "missing or non-string `file_path`");
    if (oldString == null) return err(call.id, "missing or non-string `old_string`");
    if (newString == null) return err(call.id, "missing or non-string `new_string`");
    if (oldString === newString) {
      return err(call.id, "`new_string` must differ from `old_string`");
    }
    if (isNetworkSharePath(filePath)) return err(call.id, NETWORK_SHARE_PATH_ERROR);
    if (!isAbsolute(filePath)) {
      return err(call.id, `\`file_path\` must be absolute: ${filePath}`);
    }

    try {
      const stat = statSync(filePath);
      if (stat.size > 1024 * 1024 * 1024) {
        return err(call.id, `file too large to edit safely: ${stat.size} bytes (max 1 GiB)`);
      }
    } catch {}

    const createsFile = oldString === "";
    let contents: string | null;
    try {
      contents = await Bun.file(filePath).text();
    } catch (e) {
      if (!createsFile || existsSync(filePath)) {
        return err(call.id, `failed to read ${filePath}: ${(e as Error).message}`);
      }
      contents = null;
    }
    if (createsFile && contents !== null && contents.trim() !== "") {
      return err(call.id, "Cannot create new file - file already exists.");
    }
    if (!createsFile && filePath.toLowerCase().endsWith(".ipynb")) {
      return err(
        call.id,
        "File is a Jupyter Notebook. Use the NotebookEdit tool to edit this file.",
      );
    }

    const fileContents = contents ?? "";
    const { oldString: matchOld, newString: matchNew } = createsFile
      ? { oldString, newString }
      : normalizeEditStrings({ filePath, fileContent: fileContents, oldString, newString });
    const matches = countCharMatches(fileContents, matchOld);

    const scope = readScopeKey(ctx);
    const recorded = readState(scope, filePath);
    let staleRecovered = false;
    if (contents !== null) {
      if (
        (recorded === undefined || recorded.partialView === true) &&
        !(await mayChangeUnreadFile(ctx, filePath))
      ) {
        return err(call.id, FILE_NOT_READ_MESSAGE);
      }
      if (recorded !== undefined && changedSinceView(recorded, filePath, contents)) {
        const applies = matches === 1 || (matches > 1 && replaceAllFlag);
        if (!applies || !(await mayApplyToChangedFile(ctx, filePath))) {
          return err(call.id, FILE_MODIFIED_SINCE_READ_MESSAGE);
        }
        staleRecovered = true;
      }
    }

    if (!createsFile && matches === 0) {
      return err(
        call.id,
        `\`old_string\` not found in ${filePath}. The file may have changed since you last read it — Read it again and retry with the current text.`,
      );
    }
    if (matches > 1 && !replaceAllFlag) {
      return err(
        call.id,
        `\`old_string\` appears ${matches} times — pass \`replace_all: true\` or supply more context`,
      );
    }

    const updated = editedContent(fileContents, matchOld, matchNew, replaceAllFlag);
    const endings = detectLineEndings(fileContents);
    const finalContent = applyLineEndings(updated, endings);
    await snapshotBeforeFileMutation(ctx, filePath);

    let priorMode: number | null = null;
    try {
      priorMode = statSync(filePath).mode & 0o777;
    } catch {}

    try {
      if (contents === null) mkdirSync(dirname(filePath), { recursive: true });
      await Bun.write(filePath, finalContent);
    } catch (e) {
      return err(call.id, `failed to write ${filePath}: ${(e as Error).message}`);
    }

    if (priorMode != null) chmodIfPosix(filePath, priorMode);
    recordFileMutationResult(ctx, filePath);

    // The edit does not show the model the rest of a file it saw cut short, so the view stays cut short.
    recordFileView(scope, filePath, {
      content: finalContent,
      ...(contents !== null && recorded?.partialView === true ? { partialView: true } : {}),
    });

    const fileName = basename(filePath);
    const diff = createPatch(fileName, fileContents, updated, "", "", { context: 3 });

    emitEnvBroadcast(JSON.stringify({ op: "diff", path: filePath, diff, call_id: call.id }));

    return {
      tool_use_id: call.id,
      meta: { kind: "file_edit", path: filePath, oldText: contents, newText: finalContent },
      content: JSON.stringify({
        status: "ok",
        file_path: filePath,
        replaced: replaceAllFlag ? matches : 1,
        ...(contents === null ? { created: true } : {}),
        diff,
        ...(staleRecovered ? { note: STALE_EDIT_NOTE } : {}),
      }),
    };
  },
};
