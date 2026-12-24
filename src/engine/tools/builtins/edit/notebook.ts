import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  isNetworkSharePath,
  NETWORK_SHARE_PATH_ERROR,
} from "@/engine/tools/builtins/path-guards.ts";
import {
  FILE_MODIFIED_SINCE_READ_MESSAGE,
  FILE_NOT_READ_MESSAGE,
} from "@/engine/tools/builtins/read/requirement.ts";
import {
  fileModifiedAt,
  readScopeKey,
  readState,
  updateReadState,
} from "@/engine/tools/builtins/read/state.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import NotebookEditSchema from "@/harness/tools/NotebookEdit/tool.json" with { type: "json" };
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import {
  recordFileMutationResult,
  snapshotBeforeFileMutation,
} from "@/kernel/storage/file-history.ts";

type CellType = "code" | "markdown";
type EditMode = "replace" | "insert" | "delete";

interface NotebookCell {
  id?: string;
  cell_type: CellType;
  source: string | string[];
  execution_count?: number | null;
  outputs?: unknown[];
  metadata?: Record<string, unknown>;
}

interface Notebook {
  cells: NotebookCell[];
  nbformat?: number;
  nbformat_minor?: number;
  metadata?: Record<string, unknown>;
}

interface ParsedInput {
  notebookPath: string;
  cellId: string | null;
  newSource: string;
  cellType: CellType | null;
  editMode: EditMode;
}

function parseInput(raw: unknown): ParsedInput | string {
  const obj = isRecord(raw) ? raw : {};
  const notebookPath = typeof obj.notebook_path === "string" ? obj.notebook_path : null;
  if (!notebookPath) return "`notebook_path` is required (absolute path to the .ipynb file)";
  if (!isAbsolute(notebookPath)) return `\`notebook_path\` must be absolute: ${notebookPath}`;
  if (isNetworkSharePath(notebookPath)) return NETWORK_SHARE_PATH_ERROR;
  if (!notebookPath.endsWith(".ipynb")) return "`notebook_path` must end with .ipynb";
  const editModeRaw = typeof obj.edit_mode === "string" ? obj.edit_mode : "replace";
  if (editModeRaw !== "replace" && editModeRaw !== "insert" && editModeRaw !== "delete") {
    return `\`edit_mode\` must be one of replace|insert|delete (got ${editModeRaw})`;
  }
  const cellId = typeof obj.cell_id === "string" && obj.cell_id.length > 0 ? obj.cell_id : null;
  if (editModeRaw !== "insert" && !cellId) {
    return `\`cell_id\` is required for edit_mode: ${editModeRaw}`;
  }
  const newSource = obj.new_source;
  if (typeof newSource !== "string") return "`new_source` is required and must be a string";
  const cellType = obj.cell_type === "code" || obj.cell_type === "markdown" ? obj.cell_type : null;
  return { notebookPath, cellId, newSource, cellType, editMode: editModeRaw };
}

function loadNotebook(path: string): { notebook: Notebook; text: string } | string {
  if (!existsSync(path)) return `notebook does not exist: ${path}`;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    return `failed to read ${path}: ${(err as Error).message}`;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    return `invalid notebook JSON at ${path}: ${(err as Error).message}`;
  }
  const obj = parsed as Notebook;
  if (!obj || !Array.isArray(obj.cells)) {
    return `notebook missing \`cells\` array at ${path}`;
  }
  return { notebook: obj, text: raw };
}

function generateCellId(): string {
  return Math.random().toString(36).slice(2, 10);
}

function applyReplace(
  notebook: Notebook,
  cellId: string,
  newSource: string,
  cellType: CellType | null,
): string | null {
  const idx = notebook.cells.findIndex((c) => c.id === cellId);
  if (idx === -1) return `cell_id not found: ${cellId}`;
  const current = notebook.cells[idx]!;
  if (cellType && cellType !== current.cell_type) {
    return `cell_type mismatch: cell ${cellId} is ${current.cell_type}, refusing to convert to ${cellType}`;
  }
  current.source = newSource;
  if (current.cell_type === "code") {
    current.execution_count = null;
    current.outputs = [];
  }
  return null;
}

function applyInsert(
  notebook: Notebook,
  cellId: string | null,
  newSource: string,
  cellType: CellType | null,
): string | null {
  const type: CellType = cellType ?? "code";
  const fresh: NotebookCell = {
    id: generateCellId(),
    cell_type: type,
    source: newSource,
    metadata: {},
    ...(type === "code" ? { execution_count: null, outputs: [] } : {}),
  };
  if (!cellId) {
    notebook.cells.unshift(fresh);
    return null;
  }
  const idx = notebook.cells.findIndex((c) => c.id === cellId);
  if (idx === -1) return `cell_id not found: ${cellId}`;
  notebook.cells.splice(idx + 1, 0, fresh);
  return null;
}

function applyDelete(notebook: Notebook, cellId: string): string | null {
  const idx = notebook.cells.findIndex((c) => c.id === cellId);
  if (idx === -1) return `cell_id not found: ${cellId}`;
  notebook.cells.splice(idx, 1);
  return null;
}

function persistNotebook(path: string, text: string): string | null {
  try {
    writeFileSync(path, text, "utf8");
    return null;
  } catch (err) {
    return `failed to write ${path}: ${(err as Error).message}`;
  }
}

// A cell edit needs the notebook read in this conversation, and unchanged on disk since.
function staleNotebookRefusal(scope: string, path: string): string | null {
  const recorded = readState(scope, path);
  if (recorded === undefined) return FILE_NOT_READ_MESSAGE;
  const modifiedAt = fileModifiedAt(path);
  return modifiedAt !== undefined && modifiedAt > recorded.timestamp
    ? FILE_MODIFIED_SINCE_READ_MESSAGE
    : null;
}

export const NotebookEdit: ToolHandler = {
  schema: NotebookEditSchema,
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const parsed = parseInput(call.input);
    if (typeof parsed === "string") {
      return { tool_use_id: call.id, content: parsed, is_error: true };
    }
    const scope = readScopeKey(ctx);
    const staleRefusal = staleNotebookRefusal(scope, parsed.notebookPath);
    if (staleRefusal !== null) {
      return { tool_use_id: call.id, content: staleRefusal, is_error: true };
    }
    const loaded = loadNotebook(parsed.notebookPath);
    if (typeof loaded === "string") {
      return { tool_use_id: call.id, content: loaded, is_error: true };
    }
    const { notebook, text: oldText } = loaded;
    await snapshotBeforeFileMutation(ctx, parsed.notebookPath);
    const APPLY: Record<EditMode, () => string | null> = {
      replace: () => applyReplace(notebook, parsed.cellId!, parsed.newSource, parsed.cellType),
      insert: () => applyInsert(notebook, parsed.cellId, parsed.newSource, parsed.cellType),
      delete: () => applyDelete(notebook, parsed.cellId!),
    };
    const applyError = APPLY[parsed.editMode]();
    if (applyError !== null) {
      return { tool_use_id: call.id, content: applyError, is_error: true };
    }
    const notebookText = `${JSON.stringify(notebook, null, 1)}\n`;
    const persistError = persistNotebook(parsed.notebookPath, notebookText);
    if (persistError !== null) {
      return { tool_use_id: call.id, content: persistError, is_error: true };
    }
    recordFileMutationResult(ctx, parsed.notebookPath);
    updateReadState(scope, parsed.notebookPath, notebookText);
    const summary =
      parsed.editMode === "replace"
        ? `Replaced cell ${parsed.cellId} in ${parsed.notebookPath}`
        : parsed.editMode === "insert"
          ? parsed.cellId
            ? `Inserted new cell after ${parsed.cellId} in ${parsed.notebookPath}`
            : `Prepended new cell to ${parsed.notebookPath}`
          : `Deleted cell ${parsed.cellId} from ${parsed.notebookPath}`;
    return {
      tool_use_id: call.id,
      content: summary,
      meta: { kind: "file_edit", path: parsed.notebookPath, oldText, newText: notebookText },
    };
  },
};
