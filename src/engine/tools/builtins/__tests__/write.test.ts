import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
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
import { Write } from "../write.ts";

const CURRENT_CLAUDE = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const STRICT_CLAUDE = { provider: "anthropic", model: "claude-sonnet-4-5" } as const;
const NON_CLAUDE = { provider: "kimi", model: "kimi-k3" } as const;

const readAllowed: PermissionProbe = async () => true;

let root: string;
let scope: string;
let callId = 0;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-write-read-"));
  scope = `write-read-${root}`;
});

afterEach(() => {
  clearReadStateForScope(scope);
  removeScratch(root);
});

function context(route: { provider: string; model: string } = CURRENT_CLAUDE): RequestContext {
  return {
    ...route,
    effort: null,
    sessionId: scope,
    cwd: root,
    permissionMode: "default",
    parentThreadId: scope,
    agentOwnerId: scope,
  } as RequestContext;
}

function write(ctx: RequestContext, filePath: string, content: string): Promise<ToolResult> {
  callId += 1;
  return Write.run(
    { id: `write-${callId}`, name: "Write", input: { file_path: filePath, content } },
    ctx,
  );
}

function writeWithProbe(
  ctx: RequestContext,
  filePath: string,
  content: string,
): Promise<ToolResult> {
  return runWithPermissionProbe(readAllowed, () => write(ctx, filePath, content));
}

function existingFile(name: string, content: string): string {
  const filePath = join(root, name);
  writeFileSync(filePath, content);
  return filePath;
}

function touchAfterRead(filePath: string): void {
  const recorded = readState(scope, filePath)?.timestamp ?? Date.now();
  const later = new Date(recorded + 2_000);
  utimesSync(filePath, later, later);
}

describe("Write read requirement", () => {
  it("refuses to overwrite an existing file that was never read", async () => {
    const filePath = existingFile("unread.txt", "keep me\n");
    const result = await write(context(STRICT_CLAUDE), filePath, "replaced\n");

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
    expect(readFileSync(filePath, "utf8")).toBe("keep me\n");
  });

  it("creates a new file without any Read", async () => {
    const filePath = join(root, "fresh.txt");
    const result = await write(context(NON_CLAUDE), filePath, "new\n");

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("new\n");
  });

  it("overwrites a file that was read", async () => {
    const filePath = existingFile("read.txt", "old\n");
    readSetInsert(scope, filePath, "old\n");
    const result = await write(context(NON_CLAUDE), filePath, "new\n");

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("new\n");
  });

  it("overwrites an unread file for a current Claude model when Read would run without a prompt", async () => {
    const filePath = existingFile("relaxed.txt", "old\n");
    const result = await writeWithProbe(context(), filePath, "new\n");

    expect(result.is_error).toBeUndefined();
    expect(readFileSync(filePath, "utf8")).toBe("new\n");
  });

  it("keeps the requirement for a non-Claude model even when Read would run without a prompt", async () => {
    const filePath = existingFile("strict-route.txt", "old\n");
    const result = await writeWithProbe(context(NON_CLAUDE), filePath, "new\n");

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("keeps the requirement for a notebook even for a current Claude model", async () => {
    const filePath = existingFile("book.ipynb", '{"cells":[]}\n');
    const result = await writeWithProbe(context(), filePath, '{"cells":[1]}\n');

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });

  it("treats a view cut short at the token limit as unread, even for a current Claude model", async () => {
    const filePath = existingFile("cut.txt", "one\ntwo\n");
    recordFileView(scope, filePath, {
      content: "one\n",
      startLine: 1,
      limit: 1,
      partialView: true,
    });
    const result = await writeWithProbe(context(), filePath, "new\n");

    expect(result.content).toBe(FILE_NOT_READ_MESSAGE);
  });
});

describe("Write staleness", () => {
  it("overwrites a file touched after a whole-file Read whose text is unchanged", async () => {
    const filePath = existingFile("touched-whole.txt", "same\n");
    readSetInsert(scope, filePath, "same\n");
    touchAfterRead(filePath);
    const result = await write(context(STRICT_CLAUDE), filePath, "new\n");

    expect(result.is_error).toBeUndefined();
  });

  it("refuses a file touched after a ranged Read, even when its text is unchanged", async () => {
    const filePath = existingFile("touched-ranged.txt", "one\ntwo\nthree\n");
    recordFileView(scope, filePath, { content: "one\ntwo\nthree\n", startLine: 1, limit: 1 });
    touchAfterRead(filePath);
    const result = await write(context(STRICT_CLAUDE), filePath, "new\n");

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
  });

  it("refuses a file whose text changed after it was read", async () => {
    const filePath = existingFile("changed.txt", "before\n");
    readSetInsert(scope, filePath, "before\n");
    writeFileSync(filePath, "someone else\n");
    touchAfterRead(filePath);
    const result = await write(context(STRICT_CLAUDE), filePath, "new\n");

    expect(result.content).toBe(FILE_MODIFIED_SINCE_READ_MESSAGE);
    expect(readFileSync(filePath, "utf8")).toBe("someone else\n");
  });
});
