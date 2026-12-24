import { describe, expect, test } from "bun:test";
import { taskNoticeTextFromNotification } from "@/engine/session/transcript/record-format.ts";

describe("the line a delivered notification shows", () => {
  test("is the summary of a task notification", () => {
    expect(
      taskNoticeTextFromNotification(
        "<task-notification>\n<summary>Agent &quot;tests&quot; finished</summary>\n</task-notification>",
      ),
    ).toBe('Agent "tests" finished');
  });

  test("is the sentence itself for a notification written as one", () => {
    expect(
      taskNoticeTextFromNotification('Background agent "sleeper" was stopped by the user.'),
    ).toBe('Background agent "sleeper" was stopped by the user.');
  });
});
