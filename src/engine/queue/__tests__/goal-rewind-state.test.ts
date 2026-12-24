import { afterEach, describe, expect, test } from "bun:test";
import {
  _resetGoalsForTesting,
  clearActiveGoal,
  getActiveGoal,
  restoreGoalFromRecords,
  resumeGoalFromRecords,
  setActiveGoal,
} from "@/engine/queue/state.ts";

const SESSION = "goal-rewind-test-session";

afterEach(() => {
  _resetGoalsForTesting();
});

describe("goal state across conversation rewind", () => {
  test("active goal does not survive the rewind clear", () => {
    setActiveGoal(SESSION, "must not survive rewind");
    clearActiveGoal(SESSION);
    expect(getActiveGoal(SESSION)).toBeUndefined();
  });

  test("clearing is scoped to the rewound session", () => {
    setActiveGoal(SESSION, "rewound session goal");
    setActiveGoal("other-session", "unrelated goal");
    clearActiveGoal(SESSION);
    expect(getActiveGoal(SESSION)).toBeUndefined();
    expect(getActiveGoal("other-session")?.condition).toBe("unrelated goal");
  });
});

describe("goal state restoration", () => {
  test("clears stale memory when the retained transcript has no active goal", () => {
    setActiveGoal(SESSION, "removed goal");

    expect(restoreGoalFromRecords(SESSION, [])).toBeUndefined();
    expect(getActiveGoal(SESSION)).toBeUndefined();
  });

  test("restores the latest unmet transcript goal with its evaluation state", () => {
    const restored = restoreGoalFromRecords(SESSION, [
      {
        type: "attachment",
        ts: "2026-07-18T10:00:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "old goal",
          met: false,
          sentinel: true,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:01:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "old goal",
          met: true,
          sentinel: true,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:02:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: false,
          sentinel: true,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:03:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: false,
          sentinel: true,
          reason: "one test is still failing",
          iteration: 2,
        },
      },
    ]);

    expect(restored).toEqual({
      condition: "tests pass",
      iterations: 2,
      lastReason: "one test is still failing",
      setAt: Date.parse("2026-07-18T10:02:00.000Z"),
      tokensAtStart: 0,
    });
  });

  test("resets iterations when the same goal condition is set again", () => {
    const restored = restoreGoalFromRecords(SESSION, [
      {
        type: "attachment",
        ts: "2026-07-18T10:00:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: false,
          sentinel: true,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:01:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: false,
          sentinel: true,
          reason: "one test is still failing",
          iteration: 2,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:02:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: false,
          sentinel: true,
        },
      },
    ]);

    expect(restored).toEqual({
      condition: "tests pass",
      iterations: 0,
      setAt: Date.parse("2026-07-18T10:02:00.000Z"),
      tokensAtStart: 0,
    });
  });

  test("does not restore a completed transcript goal", () => {
    const restored = restoreGoalFromRecords(SESSION, [
      {
        type: "attachment",
        ts: "2026-07-18T10:00:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: false,
          sentinel: true,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:01:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "tests pass",
          met: true,
          sentinel: true,
        },
      },
    ]);

    expect(restored).toBeUndefined();
    expect(getActiveGoal(SESSION)).toBeUndefined();
  });

  test("does not restore a goal classified as impossible", () => {
    const restored = restoreGoalFromRecords(SESSION, [
      {
        type: "attachment",
        ts: "2026-07-18T10:00:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "unreachable condition",
          met: false,
          sentinel: true,
        },
      },
      {
        type: "attachment",
        ts: "2026-07-18T10:01:00.000Z",
        attachment: {
          type: "goal_status",
          condition: "unreachable condition",
          met: false,
          sentinel: true,
          failed: true,
          reason: "required capability is unavailable",
          iteration: 1,
        },
      },
    ]);

    expect(restored).toBeUndefined();
    expect(getActiveGoal(SESSION)).toBeUndefined();
  });
});

describe("goal state on resume", () => {
  const evaluatedGoal = [
    {
      type: "attachment",
      ts: "2026-07-18T10:00:00.000Z",
      attachment: { type: "goal_status", condition: "tests pass", met: false, sentinel: true },
    },
    {
      type: "attachment",
      ts: "2026-07-18T10:01:00.000Z",
      attachment: {
        type: "goal_status",
        condition: "tests pass",
        met: false,
        sentinel: true,
        reason: "one test is still failing",
        iteration: 3,
      },
    },
  ];

  test("brings the goal back with fresh counters", () => {
    const before = Date.now();
    const resumed = resumeGoalFromRecords(SESSION, evaluatedGoal);
    expect(resumed?.condition).toBe("tests pass");
    expect(resumed?.iterations).toBe(0);
    expect(resumed?.lastReason).toBeUndefined();
    expect(resumed?.setAt).toBeGreaterThanOrEqual(before);
    expect(getActiveGoal(SESSION)).toBe(resumed);
  });

  test("brings nothing back when the transcript's goal was met", () => {
    setActiveGoal(SESSION, "stale goal");
    expect(
      resumeGoalFromRecords(SESSION, [
        ...evaluatedGoal,
        {
          type: "attachment",
          ts: "2026-07-18T10:02:00.000Z",
          attachment: { type: "goal_status", condition: "tests pass", met: true, sentinel: true },
        },
      ]),
    ).toBeUndefined();
    expect(getActiveGoal(SESSION)).toBeUndefined();
  });

  test("keeps the fresh counters when the same transcript is read again", () => {
    const resumed = resumeGoalFromRecords(SESSION, evaluatedGoal);
    expect(restoreGoalFromRecords(SESSION, evaluatedGoal)).toBe(resumed);
    expect(getActiveGoal(SESSION)?.iterations).toBe(0);
  });

  test("still rebuilds a goal the transcript set again after the resume", () => {
    resumeGoalFromRecords(SESSION, evaluatedGoal);
    const restored = restoreGoalFromRecords(SESSION, [
      ...evaluatedGoal,
      {
        type: "attachment",
        ts: "2026-07-18T11:00:00.000Z",
        attachment: { type: "goal_status", condition: "lint passes", met: false, sentinel: true },
      },
    ]);
    expect(restored).toEqual({
      condition: "lint passes",
      iterations: 0,
      setAt: Date.parse("2026-07-18T11:00:00.000Z"),
      tokensAtStart: 0,
    });
  });
});
