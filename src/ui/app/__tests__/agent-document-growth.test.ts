import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendAssistantText,
  clear as clearBackgroundTasks,
  completeTask,
  resetEmitThrottleForTests,
  setForkId,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { appendAgentRecordRaw } from "@/engine/session/append.ts";
import { agentTranscriptPathForCwd } from "@/engine/session/paths.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import {
  AGENT_DOCUMENT_POLL_MS,
  StringViewAgentDocument,
} from "@/ui/app/string-view-agent-document.ts";
import { buildStringViewRoot } from "@/ui/app/string-view-root.ts";

const SESSION_ID = "parent-session";
const FORK_ID = "fork-growth";
const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const TS = new Date(NOW).toISOString();
const WIDTH = 100;
const REFRESH_DEADLINE_MS = 1_000;
const context = { requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} };
const initialAppState = appStore.getState();
const realSetInterval = globalThis.setInterval;

/** A mount context that lets the test wait for the document's next render request. */
class RenderSignal {
  private waiters: (() => void)[] = [];
  readonly context = {
    requestRender: () => {
      for (const resolve of this.waiters.splice(0)) resolve();
    },
    pushFocus: () => {},
    popFocus: () => {},
  };

  /**
   * Resolves on the render that ends the refresh `trigger` started. A refresh renders
   * only after reading the transcript from disk, so waiting from the moment `trigger`
   * returns skips the render a document requests synchronously when it opens.
   */
  async after(trigger: () => void): Promise<void> {
    trigger();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const rendered = new Promise<void>((resolve) => this.waiters.push(resolve));
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error("the document never rendered the refresh")),
        REFRESH_DEADLINE_MS,
      );
    });
    try {
      await Promise.race([rendered, expired]);
    } finally {
      clearTimeout(timer);
    }
  }
}

let workspace: string;
let now: Mock<typeof Date.now>;
let poll: Mock<typeof setInterval>;
let taskId: string;
let viewer: StringViewAgentDocument;
let viewerSignal: RenderSignal;

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "otherside-agent-growth-"));
  now = spyOn(Date, "now").mockReturnValue(NOW);
  // Every refresh here comes from the update under test; a poll tick landing between a
  // write and its update would render a read taken before the write.
  poll = spyOn(globalThis, "setInterval").mockImplementation(((handler: () => void, ms?: number) =>
    ms === AGENT_DOCUMENT_POLL_MS
      ? realSetInterval(() => {}, 2 ** 30)
      : realSetInterval(handler, ms)) as typeof setInterval);
  const task = startTask({
    parentToolCallId: "call-growth",
    agentName: "researcher",
    agentId: "general-purpose",
    description: "survey the tools",
    cwd: workspace,
    sessionId: SESSION_ID,
    isBackgrounded: true,
  });
  setForkId(task.id, FORK_ID);
  taskId = task.id;
  viewer = new StringViewAgentDocument();
  viewerSignal = new RenderSignal();
  viewer.mount(viewerSignal.context);
});

afterEach(() => {
  viewer.unmount();
  now.mockRestore();
  poll.mockRestore();
  dispatch({ type: "view/setViewingAgent", id: null });
  appStore.setState(() => initialAppState);
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  removeScratch(workspace);
});

function transcriptPath(): string {
  return agentTranscriptPathForCwd(workspace, SESSION_ID, FORK_ID);
}

async function write(...records: SessionRecord[]): Promise<void> {
  for (const record of records) {
    await appendAgentRecordRaw({ cwd: workspace, sessionId: SESSION_ID, agentId: FORK_ID }, record);
  }
}

/** The line a record serializes to, written through a scratch fork so the real file stays untouched. */
async function serializedLine(record: SessionRecord): Promise<string> {
  const scratch = { cwd: workspace, sessionId: SESSION_ID, agentId: "line-source" };
  await appendAgentRecordRaw(scratch, record);
  const lines = readFileSync(
    agentTranscriptPathForCwd(workspace, SESSION_ID, scratch.agentId),
    "utf8",
  )
    .split("\n")
    .filter((line) => line.length > 0);
  return `${lines.at(-1)}\n`;
}

/** Time for the detailed view's own document, which renders through the root, to catch up. */
async function settle(): Promise<void> {
  for (let tick = 0; tick < 20; tick++) await new Promise((resolve) => setTimeout(resolve, 5));
}

/** Opens the agent in the viewer and waits for its first read of the transcript. */
async function openInViewer(): Promise<void> {
  await viewerSignal.after(() => dispatch({ type: "view/setViewingAgent", id: taskId }));
}

/** What the open document shows after the agent's next update reaches it. */
async function viewerAfterUpdate(): Promise<string[]> {
  await viewerSignal.after(() => {
    resetEmitThrottleForTests();
    appendAssistantText(taskId, "progress");
  });
  return shown(viewer);
}

/** What a document opened right now on the same agent shows. */
async function freshlyOpened(): Promise<string[]> {
  const fresh = new StringViewAgentDocument();
  const signal = new RenderSignal();
  await signal.after(() => fresh.mount(signal.context));
  const rows = shown(fresh);
  fresh.unmount();
  return rows;
}

function shown(document: StringViewAgentDocument): string[] {
  return [...document.snapshotScrollback(WIDTH), ...document.render(WIDTH)].map(stripAnsi);
}

const user = (content: string): SessionRecord => ({ type: "user_message", ts: TS, content });
const assistant = (content: string): SessionRecord => ({
  type: "assistant_message",
  ts: TS,
  content,
});
const call = (callId: string, server: string, tool: string): SessionRecord => ({
  type: "tool_call",
  ts: TS,
  call_id: callId,
  tool_name: `mcp__${server}__${tool}`,
  args: { query: `look up ${callId}` },
  mcpIdentity: { server, tool },
});
const result = (callId: string, text: string): SessionRecord => ({
  type: "tool_result",
  ts: TS,
  call_id: callId,
  result: text,
  is_error: false,
});

describe("an open agent document while its transcript grows", () => {
  it("shows at every step what a document opened at that step shows", async () => {
    await write(user("survey the tools"), assistant("starting with the docs server"));
    await openInViewer();
    expect(shown(viewer)).toEqual(await freshlyOpened());

    await write(call("c0", "docs", "search"));
    expect(await viewerAfterUpdate()).toEqual(await freshlyOpened());

    const halfWritten = await serializedLine(result("c0", "first page of results"));
    const cut = Math.floor(halfWritten.length / 2);
    appendFileSync(transcriptPath(), halfWritten.slice(0, cut));
    const midLine = await viewerAfterUpdate();
    expect(midLine).toEqual(await freshlyOpened());
    expect(midLine.join("\n")).not.toContain("first page of results");

    appendFileSync(transcriptPath(), halfWritten.slice(cut));
    const lineDone = await viewerAfterUpdate();
    expect(lineDone).toEqual(await freshlyOpened());
    expect(lineDone.join("\n")).toContain("first page of results");

    for (let burst = 0; burst < 5; burst++) {
      for (let index = 1; index <= 5; index++) {
        const callId = `c${burst * 5 + index}`;
        await write(
          call(callId, burst % 2 === 0 ? "docs" : "issues", "fetch"),
          result(callId, `${callId} body\n${"line of output ".repeat(12)}`),
        );
      }
      expect(await viewerAfterUpdate()).toEqual(await freshlyOpened());
    }

    await write(call("c26", "issues", "fetch"), {
      type: "content_replacement",
      ts: TS,
      kind: "tool-result",
      toolUseId: "c3",
      replacement: "c3 output moved to a file",
    });
    const replaced = await viewerAfterUpdate();
    expect(replaced).toEqual(await freshlyOpened());
    expect(replaced.join("\n")).toContain("c3 output moved to a file");
    expect(replaced.join("\n")).not.toContain("c3 body");

    await write(result("c26", "last issue"), call("c27", "issues", "list"), {
      type: "tool_result",
      ts: TS,
      call_id: "c27",
      result: [
        { type: "text", text: "c27 structured block" },
        { type: "text", text: "second block" },
      ],
      is_error: false,
    });
    const structured = await viewerAfterUpdate();
    expect(structured).toEqual(await freshlyOpened());
    expect(structured.join("\n")).toContain("issues - list (MCP)");

    await write(
      { type: "tool_call", ts: TS, call_id: "s1", tool_name: "WebSearch", args: { query: "docs" } },
      {
        type: "tool_result",
        ts: TS,
        call_id: "s1",
        result: 'Web search results for query: "docs"\n\nA **bold** answer',
        is_error: false,
        meta: {
          kind: "web_search",
          query: "docs",
          provider: "zai",
          searchCount: 1,
          durationSeconds: 2,
          sources: [],
        },
      },
    );
    const searched = await viewerAfterUpdate();
    expect(searched).toEqual(await freshlyOpened());
    expect(searched.join("\n")).toContain("Did 1 search in 2s");
    expect(searched.join("\n")).not.toContain("**bold**");

    await write(
      {
        type: "tool_call",
        ts: TS,
        call_id: "f1",
        tool_name: "WebFetch",
        args: { url: "https://example.com/docs", prompt: "summarize" },
      },
      {
        type: "tool_result",
        ts: TS,
        call_id: "f1",
        result: "# Docs\n\nThe fetched **page** text.",
        is_error: false,
        meta: { kind: "fetch", bytes: 4096, code: 200, codeText: "OK" },
      },
    );
    const fetched = await viewerAfterUpdate();
    expect(fetched).toEqual(await freshlyOpened());
    expect(fetched.join("\n")).toContain("Received 4.0 KB (200 OK)");
    expect(fetched.join("\n")).not.toContain("**page**");

    await write(assistant("all servers surveyed"));
    expect(await viewerAfterUpdate()).toEqual(await freshlyOpened());

    completeTask(taskId, { content: "all servers surveyed", isError: false });
    const finished = await viewerAfterUpdate();
    expect(finished).toEqual(await freshlyOpened());
    expect(finished.join("\n")).toContain("c25 body");
    expect(finished.join("\n")).toContain("all servers surveyed");
  });

  it("archives a finished agent's closing MCP calls instead of repainting them live", async () => {
    await write(user("survey the tools"), assistant("starting with the docs server"));
    await openInViewer();

    for (let index = 0; index < 3; index++) {
      await write(call(`m${index}`, "docs", "fetch"), result(`m${index}`, `m${index} body`));
      const running = await viewerAfterUpdate();
      expect(running).toEqual(await freshlyOpened());
    }

    completeTask(taskId, { content: "stopped after the fetches", isError: false });
    const finished = await viewerAfterUpdate();
    expect(finished).toEqual(await freshlyOpened());
    expect(finished.join("\n")).toContain("m2 body");
    const live = viewer.render(WIDTH).map(stripAnsi).join("\n");
    expect(live).not.toContain("docs - fetch (MCP)");
    expect(live).not.toContain("m2 body");
  });

  it("details a finished agent with its closing MCP calls archived", async () => {
    const root = buildStringViewRoot();
    root.mount?.(context);
    try {
      await write(user("survey the tools"), call("m0", "docs", "fetch"), result("m0", "m0 body"));
      dispatch({ type: "view/setViewingAgent", id: taskId });
      await settle();
      completeTask(taskId, { content: "stopped after the fetch", isError: false });
      await viewerAfterUpdate();
      await settle();

      dispatch({ type: "view/toggleTranscriptScreen" });
      const document = root.snapshotScrollback?.(WIDTH).map(stripAnsi).join("\n") ?? "";
      const live = root.render(WIDTH).map(stripAnsi).join("\n");
      expect(document).toContain("m0 body");
      expect(live).not.toContain("m0 body");
    } finally {
      dispatch({ type: "view/exitTranscriptScreen" });
      root.unmount?.();
    }
  });
});
