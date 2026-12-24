import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  create as createScheduledTask,
  cronToHuman,
  useProjectRootForTests,
} from "@/engine/background/cron/index.ts";
import {
  clear as clearBackgroundTasks,
  completeTask,
  startMcpTask,
  startShellTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import {
  enrollWorkflowTask,
  removeWorkflowTask,
} from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { exitBackgroundItems } from "@/ui/panels/exit/items.ts";

const MINUTE_MS = 60_000;

let projectRoot = "";

beforeEach(() => {
  projectRoot = mkdtempSync(join(tmpdir(), "exit-items-"));
  useProjectRootForTests(projectRoot);
});

afterEach(() => {
  clearBackgroundTasks();
  removeWorkflowTask("wf-1");
  useProjectRootForTests(null);
  removeScratch(projectRoot);
});

function runningShell(id: string, command: string): void {
  startShellTask({ shellId: id, command, parentToolCallId: `call-${id}` });
}

describe("work that leaving would stop", () => {
  it("is empty when nothing runs in the background", () => {
    expect(exitBackgroundItems("description")).toEqual([]);
  });

  it("names a background shell, subagent and MCP call by kind with what each runs", () => {
    runningShell("b1", "sleep 300");
    startTask({
      parentToolCallId: "call-agent",
      agentName: "explorer",
      description: "Survey the parser",
      isBackgrounded: true,
    });
    startMcpTask({
      serverName: "github",
      toolName: "search",
      parentToolCallId: "call-mcp",
      startedAt: Date.now(),
    });

    expect(exitBackgroundItems("description")).toEqual([
      { label: "shell", detail: "sleep 300" },
      { label: "subagent", detail: "Survey the parser" },
      { label: "MCP task", detail: expect.stringContaining("github") },
    ]);
  });

  it("leaves out finished work and foreground work", () => {
    runningShell("b1", "sleep 300");
    completeTask("b1", { content: "", isError: false });
    startTask({
      parentToolCallId: "call-fg",
      agentName: "fg",
      description: "fg",
      isBackgrounded: false,
    });

    expect(exitBackgroundItems("description")).toEqual([]);
  });

  it("cuts the detail to its first line and fifty columns", () => {
    runningShell("b1", `${"x".repeat(80)}`);
    runningShell("b2", "echo one\necho two");

    const [long, multiline] = exitBackgroundItems("description");
    expect(long?.detail).toBe(`${"x".repeat(49)}…`);
    expect(multiline?.detail).toBe("echo one…");
  });

  it("names a shell by its command or by its description, as asked", () => {
    startShellTask({
      shellId: "b1",
      command: "sleep 400\n  && echo done",
      displayCommand: "Sleep for 400 seconds",
      parentToolCallId: "call-b1",
    });

    expect(exitBackgroundItems("command")).toEqual([
      { label: "shell", detail: "sleep 400 && echo done" },
    ]);
    expect(exitBackgroundItems("description")).toEqual([
      { label: "shell", detail: "Sleep for 400 seconds" },
    ]);
  });

  it("lists a running workflow by its description", () => {
    enrollWorkflowTask({
      id: "wf-1",
      type: "local_workflow",
      status: "running",
      parentToolCallId: "call-wf",
      workflowRunId: "run-wf",
      cwd: projectRoot,
      sessionId: "session-1",
      workflowName: "deep-plan",
      description: "Plan the migration",
      workflowProgress: [],
      progressVersion: 0,
      agentCount: 0,
      totalTokens: 0,
      totalToolCalls: 0,
      logs: [],
      startedAt: Date.now(),
      abortController: new AbortController(),
    } as WorkflowTaskLifecycle);

    expect(exitBackgroundItems("description")).toEqual([
      { label: "workflow", detail: "Plan the migration" },
    ]);
  });

  it("lists the session's scheduled tasks but not the ones saved with the project", () => {
    const now = Date.now();
    createScheduledTask({ cron: "*/5 * * * *", prompt: "check the build", recurring: true });
    createScheduledTask({
      cron: "0 0 1 1 *",
      prompt: "remind me",
      recurring: false,
      scheduledFor: now + 30 * MINUTE_MS,
    });
    createScheduledTask({ cron: "0 9 * * *", prompt: "daily summary", durable: true });

    expect(exitBackgroundItems("description", now)).toEqual([
      { label: "scheduled task", detail: `${cronToHuman("*/5 * * * *")} · check the build` },
      { label: "scheduled task", detail: "Runs once in 30m · remind me" },
    ]);
  });
});
