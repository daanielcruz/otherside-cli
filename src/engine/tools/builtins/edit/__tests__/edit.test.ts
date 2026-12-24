import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PermissionProbe, runWithPermissionProbe } from "@/engine/agents/agent-context.ts";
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
import { Edit } from "../edit.ts";

const CURRENT_CLAUDE = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const STRICT_CLAUDE = { provider: "anthropic", model: "claude-opus-4-6" } as const;
const NON_CLAUDE = { provider: "codex", model: "gpt-5.5" } as const;

const readAllowed: PermissionProbe = async () => true;
const readAsks: PermissionProbe = async () => false;

let root: string;
let scope: string;
let callId = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-edit-read-"));
  scope = `edit-read-${root}`;
});

afterEach(() => {
  clearReadStateForScope(scope);
  removeScratch(root);
});

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    ...CURRENT_CLAUDE,
    effort: null,
    sessionId: scope,
    cwd: root,
    permissionMode: "default",
    parentThreadId: scope,
    agentOwnerId: scope,
    ...overrides,
  } as RequestContext;
}

function edit(
  ctx: RequestContext,
  input: { file_path: string; old_string: string; new_string: string; replace_all?: boolean },
): Promise<ToolResult> {
  callId += 1;
  return Edit.run({ id: `edit-${callId}`, name: "Edit", input }, ctx);
}

function editWithProbe(
  probe: PermissionProbe,
  ctx: RequestContext,
  input: { file_path: string; old_string: string; new_string: string },
): Promise<ToolResult> {
  return runWithPermissionProbe(probe, () => edit(ctx, input));
}

function writeFixture(name: string, content: string): string {
  const filePath = join(root, name);
  writeFileSync(filePath, content);
  return filePath;
}

function changeOnDisk(filePath: string, content: string): void {
  writeFileSync(filePath, content);
  const recorded = readState(scope, filePath)?.timestamp ?? Date.now();
  const later = new Date(recorded + 2_000);
  utimesSync(filePath, later, later);
}

function touch(filePath: string): void {
  changeOnDisk(filePath, readFileSync(filePath, "utf8"));
}

describe("Edit read requirement", () => {
  it("refuses an unread file for a Claude model in the strict roster, even when Read is allowed", async () => {
    const filePath = writeFixture("strict.ts", "const a = 1;\n");
    const result = await editWithProbe(readAllowed, context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "a = 1",
      new_string: "a = 2",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
    expect(readFileSync(filePath, "utf8")).toBe("const a = 1;\n");
  });

  it("refuses an unread file for a non-Claude model, even when Read is allowed", async () => {
    const filePath = writeFixture("codex.ts", "const a = 1;\n");
    const result = await editWithProbe(readAllowed, context(NON_CLAUDE), {
      file_path: filePath,
      old_string: "a = 1",
      new_string: "a = 2",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("edits an unread file for a current Claude model when Read would run without a prompt", async () => {
    const filePath = writeFixture("current.ts", "const a = 1;\n");
    const result = await editWithProbe(readAllowed, context(), {
      file_path: filePath,
      old_string: "a = 1",
      new_string: "a = 2",
    });

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("const a = 2;\n");
    expect(readState(scope, filePath)?.content).toBe("const a = 2;\n");
  });

  it("refuses an unread file for a current Claude model when Read would ask", async () => {
    const filePath = writeFixture("asks.ts", "const a = 1;\n");
    const result = await editWithProbe(readAsks, context(), {
      file_path: filePath,
      old_string: "a = 1",
      new_string: "a = 2",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("refuses an unread file when nothing can say whether Read would ask", async () => {
    const filePath = writeFixture("no-probe.ts", "const a = 1;\n");
    const result = await edit(context(), {
      file_path: filePath,
      old_string: "a = 1",
      new_string: "a = 2",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("refuses an unread file when the agent has no Read tool", async () => {
    const filePath = writeFixture("no-read-tool.ts", "const a = 1;\n");
    const result = await editWithProbe(readAllowed, context({ forkAllowSet: new Set(["Edit"]) }), {
      file_path: filePath,
      old_string: "a = 1",
      new_string: "a = 2",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("counts a ranged Read as having read the file", async () => {
    const filePath = writeFixture("ranged.ts", "one\ntwo\nthree\n");
    recordFileView(scope, filePath, { content: "one\ntwo\nthree\n", startLine: 2, limit: 1 });
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "two",
      new_string: "TWO",
    });

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("one\nTWO\nthree\n");
  });

  it("treats a view cut short at the token limit as unread", async () => {
    const filePath = writeFixture("cut.ts", "one\ntwo\nthree\n");
    recordFileView(scope, filePath, {
      content: "one\n",
      startLine: 1,
      limit: 1,
      partialView: true,
    });
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "one",
      new_string: "ONE",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("keeps a cut-short view cut short after an edit lands", async () => {
    const filePath = writeFixture("cut-kept.ts", "one\ntwo\nthree\n");
    recordFileView(scope, filePath, {
      content: "one\n",
      startLine: 1,
      limit: 1,
      partialView: true,
    });
    const result = await editWithProbe(readAllowed, context(), {
      file_path: filePath,
      old_string: "one",
      new_string: "ONE",
    });

    expect(result.is_error).toBeUndefined();
    expect(readState(scope, filePath)?.partialView).toBe(true);
  });
});

describe("Edit staleness", () => {
  it("refuses a file touched after a ranged Read, even when its text is unchanged", async () => {
    const filePath = writeFixture("ranged-touched.ts", "one\ntwo\nthree\n");
    recordFileView(scope, filePath, { content: "one\ntwo\nthree\n", startLine: 1, limit: 1 });
    touch(filePath);
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "two",
      new_string: "TWO",
    });

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
  });

  it("refuses a changed file when the edit no longer applies", async () => {
    const filePath = writeFixture("gone.ts", "one\ntwo\n");
    readSetInsert(scope, filePath, "one\ntwo\n");
    changeOnDisk(filePath, "one\nzwei\n");
    const result = await editWithProbe(readAllowed, context(), {
      file_path: filePath,
      old_string: "two",
      new_string: "TWO",
    });

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
  });

  it("applies a still-clean edit to a changed file when Read would run without a prompt, and says so", async () => {
    const filePath = writeFixture("recovered.ts", "one\ntwo\n");
    readSetInsert(scope, filePath, "one\ntwo\n");
    changeOnDisk(filePath, "uno\ntwo\n");
    const result = await editWithProbe(readAllowed, context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "two",
      new_string: "TWO",
    });

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("uno\nTWO\n");
    expect(JSON.parse(String(result.content)).note).toContain("changed on disk");
  });

  it("refuses a still-clean edit to a changed file when Read would ask", async () => {
    const filePath = writeFixture("not-recovered.ts", "one\ntwo\n");
    readSetInsert(scope, filePath, "one\ntwo\n");
    changeOnDisk(filePath, "uno\ntwo\n");
    const result = await editWithProbe(readAsks, context(), {
      file_path: filePath,
      old_string: "two",
      new_string: "TWO",
    });

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
    expect(readFileSync(filePath, "utf8")).toBe("uno\ntwo\n");
  });

  it("makes a model outside Claude read a changed file again, even when the edit still applies", async () => {
    const filePath = writeFixture("non-claude-changed.ts", "one\ntwo\n");
    readSetInsert(scope, filePath, "one\ntwo\n");
    changeOnDisk(filePath, "uno\ntwo\n");
    const result = await editWithProbe(readAllowed, context(NON_CLAUDE), {
      file_path: filePath,
      old_string: "two",
      new_string: "TWO",
    });

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
    expect(readFileSync(filePath, "utf8")).toBe("uno\ntwo\n");
  });
});

describe("Edit with an empty old_string", () => {
  it("creates a missing file and its parent directories", async () => {
    const filePath = join(root, "nested", "dir", "created.ts");
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "",
      new_string: "export {};\n",
    });

    expect(result.is_error).toBeUndefined();
    expect(JSON.parse(String(result.content)).created).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("export {};\n");
  });

  it("records the created file as read, so the next Edit needs no Read", async () => {
    const filePath = join(root, "created-then-edited.ts");
    await edit(context(STRICT_CLAUDE), { file_path: filePath, old_string: "", new_string: "a\n" });
    const second = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "a",
      new_string: "b",
    });

    expect(second.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("b\n");
  });

  it("refuses to create over a file that has content", async () => {
    const filePath = writeFixture("taken.ts", "already here\n");
    readSetInsert(scope, filePath, "already here\n");
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "",
      new_string: "new\n",
    });

    expect(result.content).toBe("Cannot create new file - file already exists.");
    expect(readFileSync(filePath, "utf8")).toBe("already here\n");
  });

  it("fills an existing empty file it has read", async () => {
    const filePath = writeFixture("empty.ts", "");
    readSetInsert(scope, filePath, "");
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "",
      new_string: "filled\n",
    });

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("filled\n");
  });

  it("refuses to fill an existing empty file it has not read", async () => {
    const filePath = writeFixture("empty-unread.ts", "");
    const result = await edit(context(STRICT_CLAUDE), {
      file_path: filePath,
      old_string: "",
      new_string: "filled\n",
    });

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
    expect(existsSync(filePath)).toBe(true);
    expect(readFileSync(filePath, "utf8")).toBe("");
  });
});
