import { afterEach, describe, expect, test } from "bun:test";
import { clear as clearInboxes, dequeue, registerAgent } from "@/engine/agents/inbox.ts";
import {
  clear,
  completeTask,
  removeTask,
  setForkId,
  startShellTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { validateToolInput } from "@/engine/tools/_infra/validate.ts";
import { BASE_TOOL_NAMES, deferredToolNames } from "@/engine/tools/index.ts";
import { toolResultText } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { ListAgents } from "../listagents.ts";
import { SendMessage } from "../sendmessage.ts";

const ctx: RequestContext = {
  provider: "anthropic",
  model: "fictional-model",
  effort: null,
  permissionMode: "default",
  sessionId: "session-cedar",
  cwd: "/fictional/project",
};
const call = { id: "list-call", name: "ListAgents", input: {} };

function agent(sessionId = ctx.sessionId) {
  return startTask({
    parentToolCallId: "spawn-call",
    agentName: "worker",
    sessionId,
    description: "Inspect cedar\nfiles",
  });
}

async function firstPage(context: RequestContext) {
  const result = await ListAgents.run(call, context);
  const rows = toolResultText(result.content).split("\n");
  const cursor = rows.pop()?.match(/^Next page: ListAgents\(\{"cursor":"([^"]+)"\}\)$/u)?.[1];
  if (!cursor) throw new Error("Expected a continuation on the last line");
  expect(cursor.length).toBeLessThanOrEqual(256);
  return { rows, cursor };
}

afterEach(() => {
  clear();
  clearInboxes();
});

describe("ListAgents", () => {
  test("is callable in the main roster between Edit and Read", () => {
    expect(BASE_TOOL_NAMES.indexOf("ListAgents")).toBe(BASE_TOOL_NAMES.indexOf("Edit") + 1);
    expect(BASE_TOOL_NAMES.indexOf("Read")).toBe(BASE_TOOL_NAMES.indexOf("ListAgents") + 1);
    expect(deferredToolNames()).not.toContain("ListAgents");
    expect(ListAgents.schema.description).toBe(
      'Lists agents you can SendMessage to — in-process subagents and forks spawned in this session, each row labeled by kind. IDs are the address: send with `SendMessage({to: "<id>", message: "..."})`, copying the id exactly as a row prints it.',
    );
    expect(ListAgents.schema.inputSchema).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        channel: {
          description: "Not available in this build; leave unset.",
          type: "string",
          maxLength: 256,
        },
        q: {
          description: "Not available in this build; leave unset.",
          type: "string",
          maxLength: 256,
        },
        cursor: {
          description:
            "The cursor the last line of a long listing gave, for its next page. Omit to list from the start.",
          type: "string",
          maxLength: 256,
        },
      },
      additionalProperties: false,
    });
    expect(validateToolInput(ListAgents.schema.inputSchema, { q: 42 }).length).toBeGreaterThan(0);
  });

  test("pages distinct visible addresses in order even if an earlier task leaves", async () => {
    const caller = { ...ctx, agentId: agent().id };
    agent("session-oak");
    const ids = Array.from({ length: 100 }, () => agent().id);
    setForkId(agent().id, ids[0]!);
    const full = await ListAgents.run(call, caller);
    expect(toolResultText(full.content).split("\n")).toHaveLength(100);

    const last = agent();
    setForkId(last.id, "fork-last");
    const { rows, cursor } = await firstPage(caller);
    expect(rows).toHaveLength(100);

    removeTask(ids[1]!);
    completeTask(last.id, { content: "done", isError: false });
    const second = await ListAgents.run({ ...call, input: { cursor } }, caller);
    expect([...rows, ...toolResultText(second.content).split("\n")]).toEqual([
      ...ids.map((id) => `[agent] ${id}\trunning\tInspect cedar files`),
      "[agent] fork-last\tcompleted\tInspect cedar files",
    ]);
  });

  test("rejects a cursor outside its session or caller, or after its address leaves", async () => {
    for (let i = 0; i < 100; i++) agent();
    const last = agent();
    setForkId(last.id, "fork-shared");
    setForkId(agent("session-oak").id, "fork-shared");
    const { cursor } = await firstPage(ctx);
    const next = { ...call, input: { cursor } };
    expect((await ListAgents.run(next, { ...ctx, sessionId: "session-oak" })).is_error).toBe(true);
    expect((await ListAgents.run(next, { ...ctx, agentId: "other" })).is_error).toBe(true);
    removeTask(last.id);
    expect((await ListAgents.run(next, ctx)).is_error).toBe(true);
  });

  test("rejects invalid cursors rather than returning the first page", async () => {
    agent();
    for (const cursor of [null, 42, "", "unknown", "x".repeat(257)]) {
      const result = await ListAgents.run({ ...call, input: { cursor } }, ctx);
      expect(result.is_error).toBe(true);
      expect(result.content).toContain("cursor");
    }
  });

  test("prints running and completed addresses that SendMessage accepts", async () => {
    const running = agent();
    setForkId(running.id, "fork-cedar");
    const finished = agent();
    completeTask(finished.id, { content: "done", isError: false });
    registerAgent("fork-cedar");
    const result = await ListAgents.run(call, ctx);
    expect(result.content).toBe(
      `[agent] fork-cedar\trunning\tInspect cedar files\n[agent] ${finished.id}\tcompleted\tInspect cedar files`,
    );
    const sent = await SendMessage.run(
      {
        id: "send-call",
        name: "SendMessage",
        input: { to: "fork-cedar", message: "Inspect oak next" },
      },
      ctx,
    );
    expect(sent.content).toContain('"delivered":true');
    expect(dequeue("fork-cedar")?.message).toBe("Inspect oak next");
  });

  test("omits shells, other sessions, and the caller while keeping user-stopped agents reachable", async () => {
    const self = agent();
    agent("session-oak");
    const stopped = agent();
    stopped.stoppedByUser = true;
    startShellTask({
      shellId: "shell-cedar",
      command: "pwd",
      parentToolCallId: "shell-call",
      sessionId: ctx.sessionId,
    });
    const result = await ListAgents.run(call, { ...ctx, agentId: self.id });
    expect(result.content).toBe(`[agent] ${stopped.id}\trunning\tInspect cedar files`);
  });
});
