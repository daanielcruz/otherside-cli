import { describe, expect, it } from "bun:test";
import type { BackgroundTask } from "@/engine/background/tasks/background.ts";
import {
  conversationOwnerKey,
  isSessionBackgroundWork,
  owningAgent,
  sessionBackgroundShells,
} from "@/engine/background/tasks/session-work.ts";

function task(overrides: Partial<BackgroundTask>): BackgroundTask {
  return {
    id: "task",
    kind: "shell",
    parentToolCallId: "call",
    agentName: "Bash",
    status: "running",
    isBackgrounded: true,
    startedAt: 0,
    runGeneration: 0,
    runToken: "token",
    lifecycleMode: "detached",
    terminalNotification: "pending",
    actions: [],
    assistantText: "",
    shellOutput: "",
    inputTokens: 0,
    outputTokens: 0,
    notified: false,
    ...overrides,
  } as BackgroundTask;
}

const testAgent = task({
  id: "agent-tests",
  kind: "agent",
  agentName: "Generalist",
  description: "Run the tests",
  forkId: "fork-tests",
});
const mainShell = task({ id: "shell-main", command: "sleep 300" });
const agentShellA = task({
  id: "shell-a",
  command: "bun test a",
  isSidechain: true,
  ownerId: "fork-tests",
});
const agentShellB = task({
  id: "shell-b",
  command: "bun test b",
  isSidechain: true,
  ownerId: "fork-tests",
});
const finishedShell = task({ id: "shell-done", status: "completed" });
const tasks = [testAgent, mainShell, agentShellA, agentShellB, finishedShell];

describe("the session's background shells", () => {
  it("are every running background shell, whichever conversation started it", () => {
    expect(sessionBackgroundShells(tasks).map((shell) => shell.id)).toEqual([
      "shell-main",
      "shell-a",
      "shell-b",
    ]);
  });

  it("count the same work as running session work", () => {
    expect(tasks.filter(isSessionBackgroundWork).map((entry) => entry.id)).toEqual([
      "agent-tests",
      "shell-main",
      "shell-a",
      "shell-b",
    ]);
  });
});

describe("an agent that answered while its own shells run", () => {
  const answeredAgent = { ...testAgent, answeredAt: 5 };
  const withAnswer = [answeredAgent, mainShell, agentShellA, agentShellB, finishedShell];

  it("is no longer running session work", () => {
    expect(isSessionBackgroundWork(answeredAgent)).toBe(false);
  });

  it("leaves its shells running session work", () => {
    expect(withAnswer.filter(isSessionBackgroundWork).map((entry) => entry.id)).toEqual([
      "shell-main",
      "shell-a",
      "shell-b",
    ]);
  });

  it("still owns the shells it started", () => {
    expect(owningAgent(agentShellA, withAnswer)?.id).toBe("agent-tests");
  });
});

describe("a conversation's owner key", () => {
  it("keys an agent without a fork yet by its task id", () => {
    expect(conversationOwnerKey(task({ id: "agent-new", kind: "agent" }))).toBe("agent-new");
    expect(conversationOwnerKey(undefined)).toBeUndefined();
  });
});

describe("the agent that started a task", () => {
  it("is found for an agent's shell and absent for the main conversation's", () => {
    expect(owningAgent(agentShellA, tasks)?.id).toBe("agent-tests");
    expect(owningAgent(mainShell, tasks)).toBeUndefined();
  });
});
