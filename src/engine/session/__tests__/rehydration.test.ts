import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { clear as clearBackgroundTasks, startTask } from "@/engine/background/tasks/background.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import {
  clearReadStateForScope,
  MAIN_SCOPE,
  readSetInsert,
} from "@/engine/tools/builtins/read/state.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import {
  createMemoryFixture,
  type MemoryFixture,
} from "@/kernel/storage/memory/__tests__/fixture.ts";
import { buildPostCompactRehydration } from "../compact/rehydration.ts";

function image(id: string): ContentBlock {
  return {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: id },
  } as ContentBlock;
}

function imagesIn(blocks: ContentBlock[]): string[] {
  return blocks
    .filter((b): b is Extract<ContentBlock, { type: "image" }> => b.type === "image")
    .map((b) => (b.source as { data: string }).data);
}

describe("buildPostCompactRehydration image carry-forward cap", () => {
  it("caps preserved images to the most-recent 5 across compaction", () => {
    const preserved = Array.from({ length: 12 }, (_, i) => image(`img-${i}`));
    const { blocks } = buildPostCompactRehydration(preserved);
    const kept = imagesIn(blocks);
    expect(kept).toHaveLength(5);
    // keeps the newest 5 (slice from the tail), drops the oldest 7
    expect(kept).toEqual(["img-7", "img-8", "img-9", "img-10", "img-11"]);
  });

  it("carries all images through when at or below the cap", () => {
    const preserved = [image("a"), image("b"), image("c")];
    const { blocks } = buildPostCompactRehydration(preserved);
    expect(imagesIn(blocks)).toEqual(["a", "b", "c"]);
  });

  it("emits no image blocks when none are preserved", () => {
    const { blocks } = buildPostCompactRehydration([]);
    expect(imagesIn(blocks)).toHaveLength(0);
  });
});

describe("buildPostCompactRehydration instruction files", () => {
  let fixture: MemoryFixture;
  let priorCwd: string;

  beforeEach(() => {
    fixture = createMemoryFixture();
    priorCwd = getTrackedCwd();
    setTrackedCwd(fixture.project);
    clearReadStateForScope(MAIN_SCOPE);
  });

  afterEach(() => {
    clearReadStateForScope(MAIN_SCOPE);
    setTrackedCwd(priorCwd);
    fixture.cleanup();
  });

  it("restores read files but not the instruction files the session loads itself", () => {
    const loaded = fixture.write("workspace/CLAUDE.md", "project rules");
    const shadowed = fixture.write("workspace/AGENTS.md", "shadowed rules");
    const nested = fixture.write("workspace/app/AGENTS.md", "nested rules");
    const source = fixture.write("workspace/app/main.ts", "export {};");
    for (const path of [loaded, shadowed, nested, source]) readSetInsert(MAIN_SCOPE, path);

    const { restoredFiles } = buildPostCompactRehydration([]);
    expect(restoredFiles.map((file) => file.path).sort()).toEqual(
      [shadowed, nested, source].sort(),
    );
  });
});

describe("buildPostCompactRehydration scoping options", () => {
  let fixture: MemoryFixture;
  let priorCwd: string;
  const forkScope = "fork-scope-1";
  const otherScope = "fork-scope-2";

  beforeEach(() => {
    fixture = createMemoryFixture();
    priorCwd = getTrackedCwd();
    clearReadStateForScope(MAIN_SCOPE);
    clearReadStateForScope(forkScope);
    clearReadStateForScope(otherScope);
    clearBackgroundTasks();
  });

  afterEach(() => {
    clearReadStateForScope(MAIN_SCOPE);
    clearReadStateForScope(forkScope);
    clearReadStateForScope(otherScope);
    clearBackgroundTasks();
    setTrackedCwd(priorCwd);
    fixture.cleanup();
  });

  it("scopes file reads, task inventory, and instruction exclusion to the supplied options", () => {
    const mainFile = fixture.write("workspace/main-only.ts", "export const mainOnly = 1;");
    const forkFile = fixture.write("workspace/fork-only.ts", "export const forkOnly = 2;");
    const forkInstruction = fixture.write("workspace/CLAUDE.md", "fork rules");
    readSetInsert(MAIN_SCOPE, mainFile);
    readSetInsert(forkScope, forkFile);
    readSetInsert(forkScope, forkInstruction);

    const ownedTask = startTask({
      parentToolCallId: "tc-owned",
      agentName: "Owned Child",
      ownerId: forkScope,
      provider: "anthropic",
      model: "claude-opus-4-6",
    });
    startTask({
      parentToolCallId: "tc-other",
      agentName: "Other Child",
      ownerId: otherScope,
      provider: "anthropic",
      model: "claude-opus-4-6",
    });

    const { blocks, restoredFiles } = buildPostCompactRehydration([], {
      readScope: forkScope,
      taskOwnerId: forkScope,
      cwd: fixture.project,
    });
    const combined = blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n");

    expect(restoredFiles.map((f) => f.path)).toEqual([forkFile]);
    expect(combined).toContain(forkFile);
    expect(combined).not.toContain(mainFile);
    expect(combined).not.toContain(forkInstruction);
    expect(combined).toContain(ownedTask.id);
    expect(combined).not.toContain("Other Child");
  });

  it("skips reads and task inventory when readScope and taskOwnerId are null, including via sessionRecordsToMessages", () => {
    const mainFile = fixture.write("workspace/leaked-main.ts", "export const leak = true;");
    readSetInsert(MAIN_SCOPE, mainFile);
    startTask({
      parentToolCallId: "tc-live",
      agentName: "Live Main Task",
      provider: "anthropic",
      model: "claude-opus-4-6",
    });

    const direct = buildPostCompactRehydration([], { readScope: null, taskOwnerId: null });
    expect(direct.blocks).toEqual([]);
    expect(direct.restoredFiles).toEqual([]);

    const rebuilt = sessionRecordsToMessages(
      [
        {
          type: "compaction_mark",
          ts: "2026-07-13T00:00:00.000Z",
          summary_ref: "Compacted summary content for subagent resume verification.",
        },
      ],
      { readScope: null, taskOwnerId: null },
    );
    const text = JSON.stringify(rebuilt);
    expect(text).not.toContain(mainFile);
    expect(text).not.toContain("Live Main Task");
  });
});
