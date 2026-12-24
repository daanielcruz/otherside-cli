import { afterEach, describe, expect, it } from "bun:test";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  clearReadStateForScope,
  copyReadState,
  coversWholeFile,
  readScopeKey,
  readSetContains,
  readSetInsert,
  readState,
  recordFileView,
  updateReadState,
} from "../state.ts";

const scope = "read-state-test";

describe("READ_STATE", () => {
  afterEach(() => {
    clearReadStateForScope(scope);
  });

  it("evicts oldest entries when cached content exceeds the byte cap", () => {
    const oneMiB = "x".repeat(1024 * 1024);

    for (let i = 0; i < 26; i += 1) {
      readSetInsert(scope, `missing-${i}.txt`, oneMiB);
    }

    expect(readSetContains(scope, "missing-0.txt")).toBe(false);
    expect(readSetContains(scope, "missing-25.txt")).toBe(true);
  });
});

describe("readScopeKey", () => {
  const baseCtx = {
    provider: "anthropic",
    model: "model",
    sessionId: "session-1",
    cwd: "/tmp",
  } as unknown as RequestContext;

  it("keeps the main scope for the main conversation", () => {
    expect(readScopeKey(baseCtx)).toBe("main");
  });

  it("scopes each agent to its own bucket", () => {
    const forkCtx = {
      ...baseCtx,
      parentThreadId: "session-1",
      agentOwnerId: "agent-a",
    } as RequestContext;
    expect(readScopeKey(forkCtx)).toBe("agent-a");
  });

  it("falls back to the session bucket for a child without an owner id", () => {
    const childCtx = { ...baseCtx, parentThreadId: "session-1" } as RequestContext;
    expect(readScopeKey(childCtx)).toBe("session-1");
  });
});

describe("coversWholeFile", () => {
  it("counts a view with no range as the whole file", () => {
    expect(coversWholeFile({ timestamp: 0, content: "a\nb\n" })).toBe(true);
  });

  it("counts a view from the top that ended before its line cap", () => {
    expect(coversWholeFile({ timestamp: 0, content: "a\nb\n", startLine: 1, limit: 2000 })).toBe(
      true,
    );
  });

  it("does not count a view that filled its line cap", () => {
    expect(coversWholeFile({ timestamp: 0, content: "a\nb\n", startLine: 1, limit: 2 })).toBe(
      false,
    );
  });

  it("does not count a view that began after the first line", () => {
    expect(coversWholeFile({ timestamp: 0, content: "b\n", startLine: 2, limit: 2000 })).toBe(
      false,
    );
  });

  it("does not count a view cut short", () => {
    expect(coversWholeFile({ timestamp: 0, content: "a\n", partialView: true })).toBe(false);
  });
});

describe("copyReadState", () => {
  const parent = "read-state-parent";
  const child = "read-state-child";

  afterEach(() => {
    clearReadStateForScope(parent);
    clearReadStateForScope(child);
  });

  it("gives the child the parent's views", () => {
    recordFileView(parent, "/tmp/read-state-copy-a.txt", { content: "a", startLine: 3, limit: 4 });
    copyReadState(parent, child);

    expect(readState(child, "/tmp/read-state-copy-a.txt")).toMatchObject({
      content: "a",
      startLine: 3,
      limit: 4,
    });
  });

  it("keeps the copy apart from later changes on either side", () => {
    readSetInsert(parent, "/tmp/read-state-copy-b.txt", "before");
    copyReadState(parent, child);
    updateReadState(child, "/tmp/read-state-copy-b.txt", "child wrote");
    readSetInsert(parent, "/tmp/read-state-copy-c.txt", "later");

    expect(readState(parent, "/tmp/read-state-copy-b.txt")?.content).toBe("before");
    expect(readSetContains(child, "/tmp/read-state-copy-c.txt")).toBe(false);
  });
});
