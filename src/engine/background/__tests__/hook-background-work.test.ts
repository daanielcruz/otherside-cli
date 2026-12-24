import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as cron from "@/engine/background/cron/index.ts";
import { backgroundWorkForHooks } from "@/engine/background/hook-background-work.ts";
import {
  answerParkedTask,
  clear as clearTasks,
  setTaskParked,
  startMcpTask,
  startShellTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import {
  enrollWorkflowTask,
  resetWorkflowTasksForTests,
} from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const SESSION = "hook-work-session";

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hook-background-work-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  clearTasks();
  resetWorkflowTasksForTests();
});

afterEach(() => {
  clearTasks();
  resetWorkflowTasksForTests();
  cron.removeMany(cron.tasks().map((task) => task.id));
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

function runningWorkflow(sessionId: string): WorkflowTaskLifecycle {
  return {
    id: `wf-${sessionId}`,
    type: "local_workflow",
    status: "running",
    parentToolCallId: `tool-wf-${sessionId}`,
    workflowRunId: `run-wf-${sessionId}`,
    cwd: root,
    sessionId,
    workflowName: "review-all",
    description: "Review every module",
    workflowProgress: [],
    progressVersion: 0,
    agentCount: 0,
    totalTokens: 0,
    totalToolCalls: 0,
    logs: [],
    startedAt: Date.now(),
    abortController: new AbortController(),
  } as WorkflowTaskLifecycle;
}

describe("the background work a Stop hook is told about", () => {
  test("lists the session's running agents, shells, MCP calls and workflows", () => {
    const agent = startTask({
      parentToolCallId: "tool-agent",
      agentName: "Reviewer",
      agentId: "code-reviewer",
      description: "Review the parser",
      sessionId: SESSION,
      isBackgrounded: true,
    });
    const shell = startShellTask({
      shellId: "shell-1",
      command: "npm run watch",
      parentToolCallId: "tool-shell",
      sessionId: SESSION,
    });
    const mcp = startMcpTask({
      serverName: "docs",
      toolName: "search",
      parentToolCallId: "tool-mcp",
      startedAt: Date.now(),
      sessionId: SESSION,
    });
    startTask({
      parentToolCallId: "tool-other",
      agentName: "Elsewhere",
      sessionId: "another-session",
      isBackgrounded: true,
    });
    enrollWorkflowTask(runningWorkflow(SESSION));
    enrollWorkflowTask(runningWorkflow("another-session"));

    expect(backgroundWorkForHooks(SESSION).backgroundTasks).toEqual([
      {
        id: agent.id,
        type: "subagent",
        status: "running",
        description: "Review the parser",
        agent_type: "code-reviewer",
      },
      {
        id: shell.id,
        type: "shell",
        status: "running",
        description: "npm run watch",
        command: "npm run watch",
      },
      {
        id: mcp.id,
        type: "MCP task",
        status: "running",
        description: expect.stringContaining("search"),
        server: "docs",
        tool: "search",
      },
      {
        id: `wf-${SESSION}`,
        type: "workflow",
        status: "running",
        description: "Review every module",
        name: "review-all",
      },
    ]);
  });

  test("leaves out an agent that answered and lists the shell it waits on", () => {
    const agent = startTask({
      parentToolCallId: "tool-answered",
      agentName: "Tester",
      description: "Run the tests",
      sessionId: SESSION,
      isBackgrounded: true,
    });
    const shell = startShellTask({
      shellId: "shell-tests",
      command: "bun test",
      parentToolCallId: "tool-tests",
      sessionId: SESSION,
      ownerId: agent.id,
    });
    setTaskParked(agent.id, true);
    answerParkedTask(agent.id, "The tests are running.");

    expect(backgroundWorkForHooks(SESSION).backgroundTasks.map((task) => task.id)).toEqual([
      shell.id,
    ]);
  });

  test("leaves out work in the foreground", () => {
    startTask({ parentToolCallId: "tool-fg", agentName: "Inline", sessionId: SESSION });

    expect(backgroundWorkForHooks(SESSION).backgroundTasks).toEqual([]);
  });

  test("lists the session's own scheduled prompts, clipped, and not the saved ones", () => {
    const scheduled = cron.create({ cron: "*/5 * * * *", prompt: "x".repeat(1005) });
    cron.create({ cron: "0 9 * * *", prompt: "saved", durable: true });

    expect(backgroundWorkForHooks(SESSION).sessionCrons).toEqual([
      {
        id: scheduled.id,
        schedule: "*/5 * * * *",
        recurring: true,
        prompt: `${"x".repeat(1000)}… [+5 chars]`,
      },
    ]);
  });
});
