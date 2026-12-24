import { afterAll, afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

// The status row reads persisted tasks under the config root, so this suite runs against a disposable one.
const CONFIG_DIR = mkdtempSync(join(tmpdir(), "otherside-session-shells-"));
const PREVIOUS_CONFIG_DIR = process.env.OTHERSIDE_CONFIG_DIR;
process.env.OTHERSIDE_CONFIG_DIR = CONFIG_DIR;

const {
  answerParkedTask,
  clear: clearBackgroundTasks,
  get: getBackgroundTask,
  setForkId,
  setTaskParked,
  startShellTask,
  startTask,
} = await import("@/engine/background/tasks/background.ts");
const { registerAllProviders } = await import("@/engine/providers/bootstrap.ts");
const { appStore, dispatch } = await import("@/store/app-store/index.ts");
const { stripAnsi } = await import("@/terminal-runtime/text/presentation-sequences.js");
const { StringViewStatusBar } = await import("@/ui/chrome/status/string-view-status-bar.ts");
const { createBackgroundTasksPanel } = await import("@/ui/panels/background-tasks/string-view.ts");
const { exitBackgroundItems } = await import("@/ui/panels/exit/items.ts");

const originalColorLevel = chalk.level;
const initialAppState = appStore.getState();
const panelCtx = { requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} };

let testAgentId = "";

/** The main conversation runs one background shell; its test agent runs two of its own. */
function startSessionWithAgentShells(): void {
  startShellTask({ shellId: "shell-main", command: "sleep 300", parentToolCallId: "call-main" });
  const agent = startTask({
    parentToolCallId: "call-agent",
    agentName: "Generalist",
    description: "Run the tests",
    isBackgrounded: true,
  });
  testAgentId = agent.id;
  setForkId(agent.id, "fork-tests");
  for (const name of ["a", "b"]) {
    startShellTask({
      shellId: `shell-${name}`,
      command: `bun test ${name}`,
      parentToolCallId: `call-${name}`,
      isSidechain: true,
      ownerId: "fork-tests",
    });
  }
}

function statusRow(width = 100): string {
  return stripAnsi(new StringViewStatusBar().render(width)[0] ?? "");
}

function panelRows(props: object, width = 100): string[] {
  const panel = createBackgroundTasksPanel(() => {}, props);
  panel.mount?.(panelCtx);
  const rows = panel.render(width).map(stripAnsi);
  panel.unmount?.();
  return rows;
}

beforeEach(() => {
  chalk.level = 3;
  registerAllProviders();
  appStore.setState(() => initialAppState);
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: {
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode: "yolo",
      multiProvider: false,
    },
  });
  clearBackgroundTasks();
  startSessionWithAgentShells();
});

afterEach(() => {
  clearBackgroundTasks();
  appStore.setState(() => initialAppState);
  chalk.level = originalColorLevel;
});

afterAll(() => {
  if (PREVIOUS_CONFIG_DIR === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = PREVIOUS_CONFIG_DIR;
  removeScratch(CONFIG_DIR);
});

describe("background shells an agent started", () => {
  it("count on the status row the same as in the Background panel", () => {
    expect(statusRow()).toContain("· 3 shells");
    const rows = panelRows({});
    expect(rows.some((row) => row.includes("3 active shells · 1 active agent"))).toBe(true);
    expect(rows.some((row) => row.includes("Shells (3)"))).toBe(true);
  });

  it("are named after their agent in the Background panel's list", () => {
    const rows = panelRows({});
    const row = (command: string) => rows.find((line) => line.includes(command)) ?? "";
    expect(row("bun test a")).toContain("bun test a · agent: Run the tests (running)");
    expect(row("bun test b")).toContain("· agent: Run the tests (running)");
    expect(row("sleep 300")).not.toContain("agent:");
  });

  it("keep their agent's name at a narrow width", () => {
    const row = panelRows({}, 60).find((line) => line.includes("bun test a")) ?? "";
    expect(row).toContain("agent: Run the tests");
  });

  it("name their agent in the shell's detail", () => {
    const shell = getBackgroundTask("shell-a");
    if (shell === undefined) throw new Error("shell-a is not running");
    const rows = panelRows({ tasks: [shell] });
    expect(rows.some((row) => /Agent:\s+Run the tests/.test(row))).toBe(true);
  });

  it("are listed, with their agent, among the work leaving would stop", () => {
    expect(exitBackgroundItems("command")).toEqual([
      { label: "shell", detail: "sleep 300" },
      { label: "subagent", detail: "Run the tests" },
      { label: "shell", detail: "bun test a · agent: Run the tests" },
      { label: "shell", detail: "bun test b · agent: Run the tests" },
    ]);
  });

  it("still count on the status row while that agent's conversation is on screen", () => {
    dispatch({ type: "view/setViewingAgent", id: testAgentId });
    expect(statusRow()).toContain("· 3 shells");
  });
});

describe("background shells of an agent that already answered", () => {
  beforeEach(() => {
    setTaskParked(testAgentId, true);
    answerParkedTask(testAgentId, "The tests are running.");
  });

  it("stay counted on the status row", () => {
    expect(statusRow()).toContain("· 3 shells");
  });

  it("are the Background panel's work, without the agent listed as running", () => {
    const rows = panelRows({});
    expect(rows.some((row) => row.includes("3 active shells"))).toBe(true);
    expect(rows.some((row) => row.includes("active agent"))).toBe(false);
    expect(rows.some((row) => row.includes("Local agents"))).toBe(false);
  });

  it("are listed among the work leaving would stop, without the agent itself", () => {
    expect(exitBackgroundItems("command")).toEqual([
      { label: "shell", detail: "sleep 300" },
      { label: "shell", detail: "bun test a · agent: Run the tests" },
      { label: "shell", detail: "bun test b · agent: Run the tests" },
    ]);
  });
});
