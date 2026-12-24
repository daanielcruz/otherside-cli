import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import {
  addUsage,
  clear as clearBackgroundTasks,
  resetEmitThrottleForTests,
  setUsageSnapshot,
  startShellTask,
  startTask,
} from "@/engine/background/tasks/background.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { setLiveOutputTokens } from "@/store/live-tokens/index.ts";
import { generatorActiveRef, turnStartedAtRef } from "@/store/turn-run/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { StringViewProgress } from "@/ui/chrome/string-view-progress.ts";
import { StringViewRunningAgents } from "@/ui/chrome/string-view-running-agents.ts";

const START = new Date("2026-01-01T00:00:00.000Z").getTime();
const FRAME_MS = 120;
const TOKENS = /[↓↑] ([\d.]+[kM]?) tokens/;

afterEach(() => {
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  setSystemTime();
  setLiveOutputTokens(0);
  generatorActiveRef.current = false;
  turnStartedAtRef.current = null;
  dispatch({ type: "view/setViewingAgent", id: null });
  dispatch({ type: "view/setSpinnerMode", mode: "requesting" });
});

/** One finished request of the agent: what its stream reported, then what it settled at. */
function finishRequest(taskId: string, contextTokens: number, outputTokens: number): void {
  setUsageSnapshot(taskId, { inputTokens: contextTokens, outputTokens: 1 });
  addUsage(taskId, { inputTokens: contextTokens, outputTokens });
}

function startAgent(): string {
  const task = startTask({
    parentToolCallId: "call-agent",
    agentName: "worker",
    description: "Waits on a command",
    isBackgrounded: true,
  });
  return task.id;
}

function workingRowTokens(progress: StringViewProgress): string | undefined {
  return stripAnsi(progress.render(140)[0] ?? "").match(TOKENS)?.[1];
}

function stripRowTokens(): string | undefined {
  const row = new StringViewRunningAgents()
    .render(140)
    .map(stripAnsi)
    .find((line) => line.includes("Waits on a command"));
  return row?.match(TOKENS)?.[1];
}

describe("the working row's token figure", () => {
  it("holds a viewed agent's figure while it waits on a shell command", () => {
    setSystemTime(new Date(START));
    const agent = startAgent();
    dispatch({ type: "view/setViewingAgent", id: agent });
    dispatch({ type: "view/setSpinnerMode", mode: "responding" });
    const progress = new StringViewProgress();
    finishRequest(agent, 30_000, 40);
    expect(workingRowTokens(progress)).toBe("30.0k");

    finishRequest(agent, 60_000, 40);
    startShellTask({
      shellId: "shell-sleep",
      command: "sleep 45",
      parentToolCallId: "call-sleep",
      ownerId: agent,
    });
    const shown = new Set<string | undefined>();
    for (let now = START; now <= START + 45_000; now += FRAME_MS) {
      setSystemTime(new Date(now));
      shown.add(workingRowTokens(progress));
    }

    expect([...shown]).toEqual(["60.1k"]);
    expect(stripRowTokens()).toBe("60.1k");
  });

  it("shows an agent's own figure as soon as its document opens over a working leader", () => {
    setSystemTime(new Date(START));
    generatorActiveRef.current = true;
    turnStartedAtRef.current = START;
    setLiveOutputTokens(200);
    const progress = new StringViewProgress();
    expect(workingRowTokens(progress)).toBe("200");

    const agent = startAgent();
    finishRequest(agent, 60_000, 40);
    dispatch({ type: "view/setViewingAgent", id: agent });
    setSystemTime(new Date(START + FRAME_MS));

    expect(workingRowTokens(progress)).toBe(stripRowTokens());
  });

  it("writes a viewed agent's figure past a million the way its strip row does", () => {
    setSystemTime(new Date(START));
    const agent = startAgent();
    finishRequest(agent, 1_200_000, 40);
    dispatch({ type: "view/setViewingAgent", id: agent });

    expect(workingRowTokens(new StringViewProgress())).toBe("1.2M");
    expect(stripRowTokens()).toBe("1.2M");
  });

  it("lands a finished fork's output on the leader's row at once", () => {
    setSystemTime(new Date(START));
    generatorActiveRef.current = true;
    turnStartedAtRef.current = START;
    setLiveOutputTokens(100);
    const progress = new StringViewProgress();
    expect(workingRowTokens(progress)).toBe("100");

    setLiveOutputTokens(4_100);
    setSystemTime(new Date(START + FRAME_MS));

    expect(workingRowTokens(progress)).toBe("4.1k");
  });
});
