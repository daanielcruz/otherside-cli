import { expect, spyOn, test } from "bun:test";
import { clear, peek, resolveGroup } from "@/kernel/channels/ask.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { AskUserQuestion } from "../askuserquestion.ts";

const context: RequestContext = {
  provider: "zai",
  model: "fixture-model",
  effort: "low",
  permissionMode: "default",
  sessionId: "fixture-session",
  cwd: ".",
};

test("an unanswered tool question arms and cancels one permission notification timer", async () => {
  const timer = setInterval(() => {}, 2147483647);
  const intervals = spyOn(globalThis, "setInterval").mockReturnValue(timer);
  const cancel = spyOn(globalThis, "clearInterval");
  const answer = AskUserQuestion.run(
    {
      id: "fixture-call",
      name: "AskUserQuestion",
      input: {
        questions: [
          { question: "Which option?", options: [{ label: "One", description: "First" }] },
        ],
      },
    },
    context,
  );
  try {
    expect(intervals).toHaveBeenCalledTimes(1);
    expect(intervals.mock.calls[0]?.[1]).toBe(6000);
    const pending = peek();
    if (pending === null) throw new Error("Missing tool question");
    resolveGroup(pending.id, {
      declined: false,
      answers: [{ question: "Which option?", answer: "One" }],
    });
    await answer;
    expect(cancel).toHaveBeenCalledWith(timer);
  } finally {
    clear();
    await answer;
    clearInterval(timer);
    cancel.mockRestore();
    intervals.mockRestore();
  }
});
