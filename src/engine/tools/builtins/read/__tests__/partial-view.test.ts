import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FILE_UNCHANGED_STUB,
  PARTIAL_VIEW_MARKER,
  Read,
} from "@/engine/tools/builtins/read/read.ts";
import {
  clearReadStateForScope,
  readState,
  recordFileView,
} from "@/engine/tools/builtins/read/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const dir = mkdtempSync(join(tmpdir(), "read-partial-view-"));
const scope = `read-partial-view-${dir}`;
afterAll(() => removeScratch(dir));
afterEach(() => clearReadStateForScope(scope));

// 1500 lines of 100 bytes: under the 256 KB size limit, over the 25000-token limit.
const LINE_COUNT = 1500;

function writeDense(name: string): string {
  const path = join(dir, name);
  const line = `${"y".repeat(99)}\n`;
  writeFileSync(path, line.repeat(LINE_COUNT));
  return path;
}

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

function read(input: Record<string, unknown>): Promise<ToolResult> {
  return Read.run({ id: `read-${crypto.randomUUID()}`, name: "Read", input }, ctx);
}

describe("Read over the token limit", () => {
  it("returns the first page of a whole-file Read, opened by a partial-view notice", async () => {
    const path = writeDense("whole.txt");
    const result = await read({ file_path: path });

    expect(result.is_error).toBeUndefined();
    expect(String(result.content)).toStartWith(`<system-reminder>${PARTIAL_VIEW_MARKER}${path}`);
    const numLines = (result.meta as { numLines: number }).numLines;
    expect(numLines).toBeGreaterThan(0);
    expect(numLines).toBeLessThan(LINE_COUNT);
  });

  it("records the page as cut short, covering only the lines it showed", async () => {
    const path = writeDense("recorded.txt");
    const result = await read({ file_path: path });
    const numLines = (result.meta as { numLines: number }).numLines;

    expect(readState(scope, path)).toMatchObject({
      startLine: 1,
      limit: numLines,
      partialView: true,
    });
  });

  it("names the line right after the page as the next page's offset", async () => {
    const path = writeDense("next-page.txt");
    const first = await read({ file_path: path });
    const numLines = (first.meta as { numLines: number }).numLines;
    const nextPage = /Read with offset=(\d+) and limit=(\d+)/.exec(String(first.content));
    const next = await read({
      file_path: path,
      offset: Number(nextPage?.[1]),
      limit: Number(nextPage?.[2]),
    });

    expect(Number(nextPage?.[1])).toBe(numLines + 1);
    expect(String(next.content)).toStartWith(`${numLines + 1}\t`);
    expect(next.meta).toMatchObject({ startLine: numLines + 1 });
  });

  it("still refuses a ranged Read", async () => {
    const path = writeDense("ranged.txt");
    const result = await read({ file_path: path, offset: 0, limit: LINE_COUNT });

    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain("exceeds maximum allowed tokens");
    expect(readState(scope, path)).toBeUndefined();
  });

  it("does not answer a repeat of a cut-short range with the unchanged stub", async () => {
    const path = writeDense("repeat.txt");
    const first = await read({ file_path: path });
    const numLines = (first.meta as { numLines: number }).numLines;
    const repeat = await read({ file_path: path, offset: 1, limit: numLines });

    expect(repeat.content).not.toBe(FILE_UNCHANGED_STUB);
  });
});

describe("Read of a line longer than the token limit", () => {
  it("shows its start and says how much of the text that is", async () => {
    const path = join(dir, "one-line.txt");
    writeFileSync(path, "word ".repeat(40_000));
    const result = await read({ file_path: path });
    const [notice = "", page = ""] = String(result.content).split("\n\n");

    expect(result.is_error).toBeUndefined();
    const shown = Number(/showing the first (\d+) of 200000 characters/.exec(notice)?.[1]);
    expect(page).toBe(`1\t${"word ".repeat(40_000).slice(0, shown)}`);
    expect(shown).toBeGreaterThan(50_000);
    expect(readState(scope, path)?.partialView).toBe(true);
  });

  it("never ends in half of a character", async () => {
    const path = join(dir, "emoji-line.txt");
    writeFileSync(path, "😀".repeat(60_000));
    const result = await read({ file_path: path });

    expect(String(result.content).isWellFormed()).toBe(true);
  });
});

describe("Read of a range over the token limit", () => {
  it("names a limit under which the same range fits", async () => {
    const path = writeDense("too-wide.txt");
    const refused = await read({ file_path: path, offset: 11, limit: 1400 });

    expect(refused.is_error).toBe(true);
    const limit = Number(
      /With this offset, set limit to (\d+) or less/.exec(String(refused.content))?.[1],
    );
    const accepted = await read({ file_path: path, offset: 11, limit });
    expect(accepted.is_error).toBeUndefined();
    expect(accepted.meta).toMatchObject({ startLine: 11, numLines: limit });
  });

  it("asks for a narrower range when not even one line fits", async () => {
    const path = join(dir, "one-wide-line.txt");
    writeFileSync(path, "word ".repeat(40_000));
    const refused = await read({ file_path: path, offset: 1, limit: 1 });

    expect(refused.is_error).toBe(true);
    expect(String(refused.content)).toContain("Use offset and limit parameters");
  });
});

describe("Read repeat of a view the model never saw whole", () => {
  it("reads the file again instead of pointing at an earlier result", async () => {
    const path = join(dir, "unseen.txt");
    writeFileSync(path, "alpha\nbeta\n");
    recordFileView(scope, path, {
      content: "alpha\nbeta\n",
      startLine: 1,
      limit: 2000,
      notInContext: true,
    });
    const result = await read({ file_path: path });

    expect(String(result.content)).toContain("alpha");
  });
});
