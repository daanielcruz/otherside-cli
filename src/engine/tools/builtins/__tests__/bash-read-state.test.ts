import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FILE_UNCHANGED_STUB, Read } from "@/engine/tools/builtins/read/read.ts";
import {
  clearReadStateForScope,
  readSetContains,
  readState,
} from "@/engine/tools/builtins/read/state.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { Bash } from "../bash.ts";

let root: string;
let scope: string;
let previousTrackedCwd: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-bash-read-state-"));
  scope = `bash-read-state-${crypto.randomUUID()}`;
  previousTrackedCwd = getTrackedCwd();
  setTrackedCwd(root);
});

afterEach(() => {
  setTrackedCwd(previousTrackedCwd);
  clearReadStateForScope(scope);
  removeScratch(root);
});

function context(): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "yolo",
    sessionId: scope,
    cwd: root,
    parentThreadId: scope,
    agentOwnerId: scope,
  };
}

function runRead(input: Record<string, unknown>): Promise<ToolResult> {
  return Read.run({ id: `read-${crypto.randomUUID()}`, name: "Read", input }, context());
}

async function runBash(command: string): Promise<ToolResult> {
  const result = await Bash.run(
    {
      id: `bash-${crypto.randomUUID()}`,
      name: "Bash",
      input: { command, dangerouslyDisableSandbox: true },
    },
    context(),
  );
  expect(result.is_error, JSON.stringify(result)).not.toBe(true);
  return result;
}

describe("Bash commands that print a file", () => {
  test("record a file a plain cat printed", async () => {
    const filePath = join(root, "notes.txt");
    writeFileSync(filePath, "alpha\nbeta\n");
    await runBash("cat notes.txt");

    expect(readState(scope, filePath)?.content).toBe("alpha\nbeta\n");
  });

  test("record an absolute shell path under its native file identity", async () => {
    const filePath = join(root, "absolute.txt");
    writeFileSync(filePath, "absolute content\n");
    const shellPath = filePath.replaceAll("\\", "/").replace(/^([A-Za-z]):/, "/$1");
    await runBash(`cat "${shellPath}"`);

    expect(readState(scope, filePath)?.content).toBe("absolute content\n");
  });

  test("record a head range in the Read tool's terms", async () => {
    const filePath = join(root, "range.txt");
    writeFileSync(filePath, "one\ntwo\nthree\n");
    await runBash("head -n 2 range.txt");

    expect(readState(scope, filePath)).toMatchObject({
      content: "one\ntwo",
      startLine: 1,
      limit: 2,
    });
  });

  test("record a sed range as the view a Read of the same lines takes", async () => {
    const filePath = join(root, "sed.txt");
    writeFileSync(filePath, "one\ntwo\nthree\nfour\n");
    await runBash("sed -n '2,3p' sed.txt");
    const read = await runRead({ file_path: filePath, offset: 2, limit: 2 });

    expect(read.content).toBe(FILE_UNCHANGED_STUB);
  });

  test("record a head range as the view a Read of the same lines takes", async () => {
    const filePath = join(root, "head.txt");
    writeFileSync(filePath, "one\ntwo\nthree\nfour\n");
    await runBash("head -n 2 head.txt");
    const read = await runRead({ file_path: filePath, offset: 1, limit: 2 });

    expect(read.content).toBe(FILE_UNCHANGED_STUB);
  });

  test("record a tail range as the view a Read of the same lines takes", async () => {
    const filePath = join(root, "tail.txt");
    writeFileSync(filePath, "one\ntwo\nthree\nfour\n");
    await runBash("tail -n 2 tail.txt");
    const read = await runRead({ file_path: filePath, offset: 3, limit: 2 });

    expect(read.content).toBe(FILE_UNCHANGED_STUB);
  });

  test("leave the line before a sed range for a Read to show", async () => {
    const filePath = join(root, "before.txt");
    writeFileSync(filePath, "one\ntwo\nthree\nfour\n");
    await runBash("sed -n '2,3p' before.txt");
    const read = await runRead({ file_path: filePath, offset: 1, limit: 2 });

    expect(read.content).toBe("1\tone\n2\ttwo");
  });

  test("resolve a relative path against the shell's working directory", async () => {
    const subdir = join(root, "sub");
    mkdirSync(subdir);
    writeFileSync(join(root, "same.txt"), "top\n");
    writeFileSync(join(subdir, "same.txt"), "nested\n");
    setTrackedCwd(subdir);
    await runBash("cat same.txt");

    expect(readState(scope, join(subdir, "same.txt"))?.content).toBe("nested\n");
    expect(readSetContains(scope, join(root, "same.txt"))).toBe(false);
  });

  test("count output too long to show, without letting it answer a later Read", async () => {
    const filePath = join(root, "big.txt");
    writeFileSync(filePath, `${"z".repeat(79)}\n`.repeat(1000));
    await runBash("cat big.txt");

    expect(readState(scope, filePath)?.notInContext).toBe(true);
  });

  test("record nothing for a command list holding another command", async () => {
    const filePath = join(root, "listed.txt");
    writeFileSync(filePath, "alpha\n");
    await runBash("cat listed.txt; ls");

    expect(readSetContains(scope, filePath)).toBe(false);
  });
});
