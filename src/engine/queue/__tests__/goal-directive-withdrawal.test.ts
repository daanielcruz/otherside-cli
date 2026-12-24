import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { SlashCommand } from "@/commands/catalog.ts";
import { handleGoal } from "@/commands/handlers/goal.ts";
import type { SlashContext } from "@/commands/types.ts";
import {
  discardMetaMessages,
  hasPendingMetaMessages,
  queueMetaMessages,
  takeMetaMessages,
} from "@/engine/queue/meta-messages.ts";
import {
  _resetGoalsForTesting,
  clearActiveGoal,
  GOAL_COMMAND_NAME,
  setActiveGoal,
} from "@/engine/queue/state.ts";

const SESSION_ID = "goal-directive-withdrawal";
const GOAL_COMMAND = { name: GOAL_COMMAND_NAME, kind: "anchor", description: "" } as SlashCommand;
const context = {
  session: { id: SESSION_ID, records: [] },
  openOverlay: () => {},
} as unknown as SlashContext;

beforeEach(() => {
  _resetGoalsForTesting();
  discardMetaMessages(SESSION_ID);
});

afterEach(() => {
  _resetGoalsForTesting();
  discardMetaMessages(SESSION_ID);
});

describe("a goal's undelivered directive", () => {
  it("is taken back when the goal ends on its own", () => {
    setActiveGoal(SESSION_ID, "reply banana");
    queueMetaMessages(SESSION_ID, GOAL_COMMAND.name, ["directive the model has not read"]);

    clearActiveGoal(SESSION_ID);

    expect(hasPendingMetaMessages(SESSION_ID)).toBe(false);
  });

  it("is taken back by /goal clear after the goal already ended", async () => {
    setActiveGoal(SESSION_ID, "reply banana");
    queueMetaMessages(SESSION_ID, GOAL_COMMAND.name, ["directive the model has not read"]);
    // The check ended the goal while its directive still waited for the next request.
    _resetGoalsForTesting();

    const result = await handleGoal(GOAL_COMMAND, "clear", context);

    expect(result.feedback).toBe("No goal set");
    expect(takeMetaMessages(SESSION_ID)).toEqual([]);
  });

  it("gives way to the directive of the goal that replaces it", () => {
    setActiveGoal(SESSION_ID, "first goal");
    queueMetaMessages(SESSION_ID, GOAL_COMMAND.name, ["first goal's directive"]);

    setActiveGoal(SESSION_ID, "second goal");

    expect(hasPendingMetaMessages(SESSION_ID)).toBe(false);
  });

  it("leaves what other commands queued for the model", () => {
    setActiveGoal(SESSION_ID, "reply banana");
    queueMetaMessages(SESSION_ID, GOAL_COMMAND.name, ["directive the model has not read"]);
    queueMetaMessages(SESSION_ID, "effort", ["effort note"]);

    clearActiveGoal(SESSION_ID);

    expect(takeMetaMessages(SESSION_ID)).toEqual(["effort note"]);
  });
});
