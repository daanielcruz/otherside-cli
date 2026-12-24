import { describe, expect, it } from "bun:test";
import { partitionForConcurrency } from "@/engine/queue/runtime/concurrency.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";

registerAllBuiltins();

let next = 0;
function bash(command: string): ToolCall {
  next += 1;
  return { id: `b${next}`, name: "Bash", input: { command } } as ToolCall;
}

function shape(groups: ToolCall[][]): string[][] {
  return groups.map((group) =>
    group.map((call) => String((call.input as { command?: string }).command ?? call.name)),
  );
}

describe("tool-call concurrency groups", () => {
  it("runs consecutive read-only Bash commands together", () => {
    const groups = partitionForConcurrency([
      bash("git status"),
      bash("git log --oneline -3"),
      bash("ls -la"),
    ]);
    expect(shape(groups)).toEqual([["git status", "git log --oneline -3", "ls -la"]]);
  });

  it("runs a command that changes anything on its own, splitting the run around it", () => {
    const groups = partitionForConcurrency([
      bash("ls"),
      bash("rm -rf build"),
      bash("cat package.json"),
      bash("cd src && ls"),
    ]);
    expect(shape(groups)).toEqual([
      ["ls"],
      ["rm -rf build"],
      ["cat package.json"],
      ["cd src && ls"],
    ]);
  });

  it("groups read-only Bash with other concurrency-safe tools", () => {
    const read = { id: "r1", name: "Read", input: { file_path: "/tmp/a" } } as ToolCall;
    expect(shape(partitionForConcurrency([bash("ls"), read]))).toEqual([["ls", "Read"]]);
  });

  it("runs a call whose input it cannot judge on its own", () => {
    const odd = { id: "x", name: "Bash", input: null } as unknown as ToolCall;
    expect(partitionForConcurrency([bash("ls"), odd]).map((g) => g.length)).toEqual([1, 1]);
  });
});
