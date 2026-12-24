import { afterEach, expect, test } from "bun:test";
import { sessionActivity } from "@/engine/background/activity.ts";
import {
  appendAction,
  appendAssistantText,
  clear,
  completeTask,
  get,
  observeTaskForkStatus,
  setTaskParked,
  startTask,
} from "../background.ts";

afterEach(() => clear());

test("activity excludes private task payloads and other sessions", () => {
  const task = startTask({
    parentToolCallId: "agent-tool",
    sessionId: "session",
    agentName: "worker",
    prompt: "PRIVATE_PROMPT",
  });
  appendAssistantText(task.id, "PRIVATE_ACTIVITY_REASONING");
  startTask({ parentToolCallId: "other-tool", sessionId: "other-session", agentName: "other" });
  const snapshot = sessionActivity("session");
  expect(snapshot.agents).toHaveLength(1);
  expect(snapshot.agents[0]).toMatchObject({
    id: task.id,
    parentToolCallId: "agent-tool",
    status: "running",
  });
  expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
  expect(JSON.stringify(snapshot)).not.toContain("other-tool");
});

test("activity uses registered subtree actions and waits on parked work", () => {
  const parent = startTask({
    parentToolCallId: "parent-tool",
    sessionId: "session",
    agentName: "parent",
  });
  const child = startTask({
    parentToolCallId: "child-tool",
    parentTaskId: parent.id,
    sessionId: "session",
    agentName: "child",
  });
  appendAction(child.id, {
    id: "read",
    toolName: "Read",
    argsLabel: "file.txt",
    running: true,
    ts: 1,
  });
  expect(sessionActivity("session").agents[0]?.activity).toBe("Read(file.txt)");
  setTaskParked(parent.id, true);
  expect(sessionActivity("session").agents[0]?.status).toBe("waiting");
  completeTask(child.id, { content: "finished", isError: false });
  expect(sessionActivity("session").agents[1]?.status).toBe("completed");
});

test("retry clears when progress resumes and quota remains on a failed task", () => {
  const task = startTask({ parentToolCallId: "tool", sessionId: "session", agentName: "worker" });
  observeTaskForkStatus(task.id, {
    cwd: "/workspace",
    event: {
      kind: "fork_retry_status",
      forkId: "fork",
      attempt: 1,
      maxAttempts: 3,
      delayMs: 25,
      reason: "busy",
    },
  });
  expect(sessionActivity("session").agents[0]?.retry?.attempt).toBe(1);
  observeTaskForkStatus(task.id, {
    cwd: "/workspace",
    event: { kind: "fork_text_delta", forkId: "fork", text: "PRIVATE" },
  });
  expect(sessionActivity("session").agents[0]?.retry).toBeUndefined();
  observeTaskForkStatus(task.id, {
    cwd: "/workspace",
    event: {
      kind: "fork_quota_exhausted",
      forkId: "fork",
      provider: "xai",
      model: "test",
      resetEpochMs: null,
      message: "Quota exhausted",
    },
  });
  completeTask(task.id, { content: "Quota exhausted", isError: true });
  expect(sessionActivity("session").agents[0]).toMatchObject({
    status: "failed",
    quota: { resetEpochMs: null, message: "Quota exhausted" },
  });
});

test("an agent working in another directory keeps the directory that holds its transcript", () => {
  const task = startTask({
    parentToolCallId: "tool",
    sessionId: "session",
    agentName: "worker",
    cwd: "/workspace",
  });
  observeTaskForkStatus(task.id, {
    cwd: "/workspace/.worktrees/worker",
    event: { kind: "fork_text_delta", forkId: "fork", text: "text" },
  });
  expect(get(task.id)?.cwd).toBe("/workspace");
  expect(sessionActivity("session").agents[0]?.cwd).toBe("/workspace/.worktrees/worker");
});
