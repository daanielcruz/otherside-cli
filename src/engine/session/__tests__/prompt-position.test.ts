import { describe, expect, test } from "bun:test";
import { forgetPromptPositions, openPromptPosition } from "@/engine/session/prompt-position.ts";

describe("prompt position", () => {
  test("a typed prompt counts a new prompt and a new turn", () => {
    const session = "prompt-position-typed";
    const first = openPromptPosition(session, "human");
    const second = openPromptPosition(session, "human");
    expect([first.promptIndex, first.turnIndex]).toEqual([1, 1]);
    expect([second.promptIndex, second.turnIndex]).toEqual([2, 2]);
    expect(second.promptId).not.toBe(first.promptId);
    expect(first.promptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test("a turn opened by notifications keeps the prompt count and counts a turn", () => {
    const session = "prompt-position-notified";
    openPromptPosition(session, "human");
    const notified = openPromptPosition(session, "task_notification");
    expect(notified).toMatchObject({ origin: "task_notification", promptIndex: 1, turnIndex: 2 });
  });

  test("a forgotten session counts from the start again", () => {
    const session = "prompt-position-forgotten";
    openPromptPosition(session, "human");
    forgetPromptPositions(session);
    expect(openPromptPosition(session, "human")).toMatchObject({ promptIndex: 1, turnIndex: 1 });
  });
});
