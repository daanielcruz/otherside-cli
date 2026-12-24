import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateToolInput } from "@/engine/tools/_infra/validate.ts";
import {
  FILE_MODIFIED_SINCE_READ_MESSAGE,
  FILE_NOT_READ_MESSAGE,
} from "@/engine/tools/builtins/read/requirement.ts";
import {
  clearReadStateForScope,
  readSetInsert,
  readState,
  recordFileView,
} from "@/engine/tools/builtins/read/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { NotebookEdit } from "../notebook.ts";

const NOTEBOOK = {
  cells: [{ id: "cell-1", cell_type: "code", source: "print(1)", outputs: [], metadata: {} }],
  nbformat: 4,
  nbformat_minor: 5,
  metadata: {},
};

let root: string;
let scope: string;
let notebookPath: string;
let callId = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-notebook-read-"));
  scope = `notebook-read-${root}`;
  notebookPath = join(root, "analysis.ipynb");
  writeFileSync(notebookPath, JSON.stringify(NOTEBOOK));
});

afterEach(() => {
  clearReadStateForScope(scope);
  removeScratch(root);
});

function context(): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    sessionId: scope,
    cwd: root,
    permissionMode: "default",
    parentThreadId: scope,
    agentOwnerId: scope,
  } as RequestContext;
}

function cellCall(input: Record<string, unknown>) {
  callId += 1;
  return {
    id: `notebook-${callId}`,
    name: "NotebookEdit",
    input: { notebook_path: notebookPath, cell_id: "cell-1", ...input },
  };
}

function replaceCell(source: string): Promise<ToolResult> {
  return NotebookEdit.run(cellCall({ new_source: source }), context());
}

function cellSource(): unknown {
  return JSON.parse(readFileSync(notebookPath, "utf8")).cells[0].source;
}

describe("NotebookEdit source requirement", () => {
  it.each(["replace", "insert", "delete"])("requires a string for %s", async (editMode) => {
    readSetInsert(scope, notebookPath, "");
    for (const source of [{}, { new_source: null }, { new_source: 42 }]) {
      const call = cellCall({ edit_mode: editMode, ...source });
      const issues = validateToolInput(NotebookEdit.schema.inputSchema, call.input);
      expect(issues.map((issue) => issue.path)).toEqual([["new_source"]]);
      const result = await NotebookEdit.run(call, context());
      expect(result.is_error).toBe(true);
      expect(result.content).toContain("new_source");
      expect(readFileSync(notebookPath, "utf8")).toBe(JSON.stringify(NOTEBOOK));
    }
  });

  it("accepts an empty source for deletion only after Read", async () => {
    const call = cellCall({ edit_mode: "delete", new_source: "" });
    expect(validateToolInput(NotebookEdit.schema.inputSchema, call.input)).toEqual([]);
    expect((await NotebookEdit.run(call, context())).content).toBe(FILE_NOT_READ_MESSAGE);
    expect(cellSource()).toBe("print(1)");

    readSetInsert(scope, notebookPath, "");
    const result = await NotebookEdit.run(call, context());
    expect(result.is_error).toBeUndefined();
    expect(JSON.parse(readFileSync(notebookPath, "utf8")).cells).toEqual([]);
  });
});

describe("NotebookEdit read requirement", () => {
  it("refuses a notebook that was never read", async () => {
    const result = await replaceCell("print(2)");

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
    expect(cellSource()).toBe("print(1)");
  });

  it("edits a notebook that was read", async () => {
    readSetInsert(scope, notebookPath, "");
    const result = await replaceCell("print(2)");

    expect(result.is_error).toBeUndefined();
    expect(cellSource()).toBe("print(2)");
  });

  it("accepts a view cut short, since any Read of the notebook shows its cell ids", async () => {
    recordFileView(scope, notebookPath, { content: "", partialView: true });
    const result = await replaceCell("print(2)");

    expect(result.is_error).toBeUndefined();
  });

  it("refuses a notebook modified on disk after it was read", async () => {
    readSetInsert(scope, notebookPath, "");
    const recorded = readState(scope, notebookPath)?.timestamp ?? Date.now();
    const later = new Date(recorded + 2_000);
    utimesSync(notebookPath, later, later);
    const result = await replaceCell("print(2)");

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
    expect(cellSource()).toBe("print(1)");
  });

  it("records its own write, so the next cell edit needs no new Read", async () => {
    readSetInsert(scope, notebookPath, "");
    await replaceCell("print(2)");
    const second = await replaceCell("print(3)");

    expect(second.is_error).toBeUndefined();
    expect(cellSource()).toBe("print(3)");
    expect(readState(scope, notebookPath)?.content).toBe(readFileSync(notebookPath, "utf8"));
  });

  it("tells the model in its description to Read the notebook first", () => {
    expect(NotebookEdit.schema.description).toContain(
      "You must use the Read tool on the notebook in this conversation before editing it",
    );
  });
});
