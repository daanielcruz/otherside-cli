import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_UNCHANGED_STUB, Read } from "@/engine/tools/builtins/read/read.ts";
import { clearReadStateForScope, readState } from "@/engine/tools/builtins/read/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const dir = mkdtempSync(join(tmpdir(), "read-range-"));
const scope = `read-range-${dir}`;
afterAll(() => removeScratch(dir));
afterEach(() => clearReadStateForScope(scope));

const ctx = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  effort: null,
  sessionId: scope,
  cwd: dir,
  permissionMode: "default",
  parentThreadId: scope,
  agentOwnerId: scope,
} as RequestContext;

function writeNumbered(name: string, lineCount: number): string {
  const path = join(dir, name);
  const lines = Array.from({ length: lineCount }, (_, index) => `line ${index + 1}`);
  writeFileSync(path, `${lines.join("\n")}\n`);
  return path;
}

function read(input: Record<string, unknown>): Promise<ToolResult> {
  return Read.run({ id: `read-${crypto.randomUUID()}`, name: "Read", input }, ctx);
}

describe("Read offset", () => {
  it("starts at the first line for offset 0", async () => {
    const path = writeNumbered("zero.txt", 5);
    const result = await read({ file_path: path, offset: 0, limit: 2 });

    expect(result.content).toBe("1\tline 1\n2\tline 2");
  });

  it("starts at the first line for offset 1", async () => {
    const path = writeNumbered("one.txt", 5);
    const result = await read({ file_path: path, offset: 1, limit: 2 });

    expect(result.content).toBe("1\tline 1\n2\tline 2");
  });

  it("starts at the line the offset names", async () => {
    const path = writeNumbered("named.txt", 5);
    const result = await read({ file_path: path, offset: 3, limit: 2 });

    expect(result.content).toBe("3\tline 3\n4\tline 4");
    expect(result.meta).toEqual({ kind: "read", numLines: 2, startLine: 3, totalLines: 5 });
  });

  it("starts at the line the offset names in a file over the size limit", async () => {
    const path = join(dir, "oversized.txt");
    const lines = Array.from({ length: 4000 }, (_, index) => `${index + 1} ${"x".repeat(80)}`);
    writeFileSync(path, `${lines.join("\n")}\n`);
    const result = await read({ file_path: path, offset: 120, limit: 1 });

    expect(result.content).toBe(`120\t${lines[119]}`);
  });

  it("records the view from the line the offset names", async () => {
    const path = writeNumbered("recorded.txt", 5);
    await read({ file_path: path, offset: 3, limit: 2 });

    expect(readState(scope, path)).toMatchObject({ startLine: 3, limit: 2 });
  });

  it("warns with the offset given when it is past the end of the file", async () => {
    const path = writeNumbered("short.txt", 5);
    const result = await read({ file_path: path, offset: 9, limit: 2 });

    expect(result.content).toBe(
      "<system-reminder>Warning: the file exists but is shorter than the provided offset (9). The file has 5 lines.</system-reminder>",
    );
    expect(result.meta).toEqual({ kind: "read", numLines: 0, startLine: 9, totalLines: 5 });
  });

  it("shows the last line for an offset naming it", async () => {
    const path = writeNumbered("last.txt", 5);
    const result = await read({ file_path: path, offset: 5 });

    expect(result.content).toBe("5\tline 5");
  });
});

describe("Read without a limit", () => {
  it("returns every line of a file that fits, however many they are", async () => {
    const path = writeNumbered("many-lines.txt", 3000);
    const result = await read({ file_path: path });

    expect(String(result.content)).toEndWith("3000\tline 3000");
    expect(result.meta).toEqual({ kind: "read", numLines: 3000, startLine: 1, totalLines: 3000 });
  });

  it("runs from its offset to the end of the file", async () => {
    const path = writeNumbered("to-the-end.txt", 3000);
    const result = await read({ file_path: path, offset: 500 });

    expect(result.meta).toMatchObject({ numLines: 2501, startLine: 500 });
    expect(readState(scope, path)?.limit).toBeUndefined();
  });

  it("returns a long line whole", async () => {
    const path = join(dir, "long-line.txt");
    const line = "x".repeat(9000);
    writeFileSync(path, `${line}\nend\n`);
    const result = await read({ file_path: path });

    expect(result.content).toBe(`1\t${line}\n2\tend`);
  });
});

describe("Read repeat of an unchanged range", () => {
  it("answers the same range with the unchanged stub", async () => {
    const path = writeNumbered("repeat.txt", 5);
    await read({ file_path: path, offset: 3, limit: 2 });
    const repeat = await read({ file_path: path, offset: 3, limit: 2 });

    expect(repeat.content).toBe(FILE_UNCHANGED_STUB);
  });

  it("answers offset 1 after offset 0 with the unchanged stub", async () => {
    const path = writeNumbered("top.txt", 5);
    await read({ file_path: path, offset: 0, limit: 2 });
    const repeat = await read({ file_path: path, offset: 1, limit: 2 });

    expect(repeat.content).toBe(FILE_UNCHANGED_STUB);
  });

  it("answers an offset 1 Read after a whole-file Read with the unchanged stub", async () => {
    const path = writeNumbered("whole.txt", 5);
    await read({ file_path: path });
    const repeat = await read({ file_path: path, offset: 1 });

    expect(repeat.content).toBe(FILE_UNCHANGED_STUB);
  });

  it("reads a range starting one line later afresh", async () => {
    const path = writeNumbered("shifted.txt", 5);
    await read({ file_path: path, offset: 3, limit: 2 });
    const shifted = await read({ file_path: path, offset: 4, limit: 2 });

    expect(shifted.content).toBe("4\tline 4\n5\tline 5");
  });
});
