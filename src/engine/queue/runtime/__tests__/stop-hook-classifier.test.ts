import { describe, expect, test } from "bun:test";
import {
  parseStopConditionVerdict,
  stopConditionFeedback,
} from "@/engine/queue/runtime/stop-hook-classifier.ts";
import type { Message } from "@/kernel/std/types/message.ts";

function userText(text: string): Message {
  return { role: "user", content: [{ type: "text", text }] };
}

describe("a stop condition verdict", () => {
  test("needs only ok", () => {
    expect(parseStopConditionVerdict('{"ok":false}')).toEqual({ ok: false });
    expect(parseStopConditionVerdict('{"ok":true}')).toEqual({ ok: true });
  });

  test("keeps a reason it was given", () => {
    expect(parseStopConditionVerdict('{"ok":false,"reason":"one test fails"}')).toEqual({
      ok: false,
      reason: "one test fails",
    });
  });

  test("reads a null impossible as not given", () => {
    expect(parseStopConditionVerdict('{"ok":false,"impossible":null,"reason":"x"}')).toEqual({
      ok: false,
      reason: "x",
    });
  });

  test("rejects a reason that is not text", () => {
    expect(parseStopConditionVerdict('{"ok":false,"reason":3}')).toBeNull();
  });

  test("rejects an answer without ok", () => {
    expect(parseStopConditionVerdict('{"reason":"done"}')).toBeNull();
  });
});

describe("unmet stop condition feedback", () => {
  const longCondition = "c".repeat(520);

  test("quotes the condition in full the first time", () => {
    expect(
      stopConditionFeedback({ condition: longCondition, reason: "not yet", messages: [] }),
    ).toBe(`Stop hook feedback:\n[${longCondition}]: not yet`);
  });

  test("repeats only its first 500 characters once the conversation quoted it", () => {
    const messages = [userText(`Stop hook feedback:\n[${longCondition}]: not yet`)];
    expect(stopConditionFeedback({ condition: longCondition, reason: "still not", messages })).toBe(
      `Stop hook feedback:\n[${"c".repeat(500)}… [+20 chars]]: still not`,
    );
  });

  test("keeps a short condition whole even when repeated", () => {
    const messages = [userText("Stop hook feedback:\n[tests pass]: not yet")];
    expect(stopConditionFeedback({ condition: "tests pass", reason: "still not", messages })).toBe(
      "Stop hook feedback:\n[tests pass]: still not",
    );
  });

  test("ignores a quote that only the assistant wrote", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "text", text: `[${longCondition}]: quoted` }] },
    ];
    expect(stopConditionFeedback({ condition: longCondition, reason: "x", messages })).toBe(
      `Stop hook feedback:\n[${longCondition}]: x`,
    );
  });

  test("says the condition is not satisfied when the verdict gave no reason", () => {
    expect(
      stopConditionFeedback({ condition: "tests pass", reason: undefined, messages: [] }),
    ).toBe("Stop hook feedback:\n[tests pass]: condition not satisfied");
  });
});
