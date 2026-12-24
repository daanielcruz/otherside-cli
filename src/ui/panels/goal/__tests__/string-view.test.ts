import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTaskOutputSession } from "@/engine/background/tasks/output-files.ts";
import { goalVerdictEntry } from "@/engine/queue/runtime/goal-verdict.ts";
import {
  _resetGoalsForTesting,
  getActiveGoal,
  recordUnmetVerdict,
  setActiveGoal,
} from "@/engine/queue/state.ts";
import {
  _resetSessionOutputTokensForTesting,
  addSessionOutputTokens,
} from "@/engine/session/usage/output-tokens.ts";
import { transcriptActions } from "@/store/transcript/index.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { activeGoalMetrics, createGoalPanel } from "@/ui/panels/goal/string-view.ts";

const SESSION_ID = "goal-panel-session";

function panelText(width = 140): string[] {
  return createGoalPanel(() => {})
    .render(width)
    .map((row) => stripAnsi(row).trimEnd())
    .filter((row) => row.trim().length > 0 && !/^─+$/.test(row));
}

beforeEach(() => {
  _resetGoalsForTesting();
  _resetSessionOutputTokensForTesting();
  transcriptActions.clear();
  setTaskOutputSession({ sessionId: SESSION_ID, cwd: process.cwd() });
});

afterEach(() => {
  _resetGoalsForTesting();
  _resetSessionOutputTokensForTesting();
  transcriptActions.clear();
});

describe("goal panel", () => {
  it("says no goal is set and how to set one", () => {
    expect(panelText()).toEqual([
      "  Goal",
      "  No goal set",
      "  /goal <condition> to set one",
      "  Esc to dismiss",
    ]);
  });

  it("shows an active goal with its condition and the first line of its last check", () => {
    setActiveGoal(SESSION_ID, "OFFLINE_NOT_MET_CONDITION");
    recordUnmetVerdict(SESSION_ID, "Still lacks evidence.\nSECOND_LINE");
    const rows = panelText();
    expect(rows[0]).toBe("  ◎ Goal active");
    expect(rows[1]).toMatch(/^ {2}running \d+s · 1 turn · 0 tokens$/);
    expect(rows.slice(2)).toEqual([
      "  Goal: OFFLINE_NOT_MET_CONDITION",
      "  Last check: Still lacks evidence.",
      "  /goal clear to stop early · Esc to dismiss",
    ]);
  });

  it("wraps a long last check under itself", () => {
    setActiveGoal(SESSION_ID, "c");
    recordUnmetVerdict(
      SESSION_ID,
      "Offline fixture says the condition still lacks transcript evidence.",
    );
    expect(panelText(60).slice(3, 5)).toEqual([
      "  Last check: Offline fixture says the condition still",
      "              lacks transcript evidence.",
    ]);
  });

  it("counts turns only once a check reached a verdict, and tokens only since the goal began", () => {
    addSessionOutputTokens(SESSION_ID, 500);
    const goal = setActiveGoal(SESSION_ID, "c");
    addSessionOutputTokens(SESSION_ID, 234);
    expect(activeGoalMetrics(goal, goal.setAt + 4_000)).toBe("running 4s · 234 tokens");
    recordUnmetVerdict(SESSION_ID, undefined);
    expect(activeGoalMetrics(getActiveGoal(SESSION_ID)!, goal.setAt + 4_000)).toBe(
      "running 4s · 1 turn · 234 tokens",
    );
  });

  it("shows the last goal the conversation achieved once none is active", () => {
    transcriptActions.replace([
      goalVerdictEntry("g1", {
        outcome: "met",
        condition: "Transcript contains DONE",
        iteration: 1,
        durationMs: 0,
        tokens: 26,
      }),
    ]);
    expect(panelText()).toEqual([
      "  ✔ Goal achieved",
      "  0s · 1 turn · 26 tokens",
      "  Goal: Transcript contains DONE",
      "  /goal <condition> to set another · Esc to dismiss",
    ]);
  });
});
