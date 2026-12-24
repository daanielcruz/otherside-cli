import { afterEach, describe, expect, it } from "bun:test";
import {
  answeredBtwHistory,
  clearBtwTurns,
  completeBtwTurn,
  listBtwTurns,
  reopenBtwTurn,
  startBtwTurn,
} from "@/store/btw-store/index.ts";

afterEach(() => {
  clearBtwTurns();
});

describe("btw-store", () => {
  it("caps answered exchanges at 20, evicting the oldest", () => {
    for (let i = 1; i <= 25; i += 1) {
      const turn = startBtwTurn(`Question ${i}`);
      completeBtwTurn(turn.id, {
        response: `Answer ${i}`,
        synthetic: false,
        status: "answered",
      });
    }

    const history = answeredBtwHistory();
    expect(history).toHaveLength(20);
    expect(history[0]).toEqual({ question: "Question 6", response: "Answer 6" });
    expect(history[19]).toEqual({ question: "Question 25", response: "Answer 25" });
    expect(listBtwTurns()).toHaveLength(20);
  });

  it("never includes failed, cancelled, pending, or synthetic turns in answeredBtwHistory", () => {
    const t1 = startBtwTurn("Real one");
    completeBtwTurn(t1.id, { response: "Real answer", synthetic: false, status: "answered" });

    const t2 = startBtwTurn("Synthetic one");
    completeBtwTurn(t2.id, {
      response: "(The model tried to call Read instead of answering directly.)",
      synthetic: true,
      status: "answered",
    });

    const t3 = startBtwTurn("Failed one");
    completeBtwTurn(t3.id, {
      response: null,
      synthetic: false,
      status: "error",
      error: "Provider error",
    });

    const t4 = startBtwTurn("Cancelled one");
    completeBtwTurn(t4.id, { response: null, synthetic: false, status: "cancelled" });

    startBtwTurn("Still pending");

    expect(answeredBtwHistory()).toEqual([{ question: "Real one", response: "Real answer" }]);
  });

  it("reopenBtwTurn returns pending turn, else last real answer, else null", () => {
    // Empty store -> null
    expect(reopenBtwTurn()).toBeNull();

    // Only a failed turn -> null
    const failedOnly = startBtwTurn("Fails");
    completeBtwTurn(failedOnly.id, {
      response: null,
      synthetic: false,
      status: "error",
      error: "boom",
    });
    expect(reopenBtwTurn()).toBeNull();

    // Real answer -> returns that answer
    const answered = startBtwTurn("First real");
    completeBtwTurn(answered.id, {
      response: "First reply",
      synthetic: false,
      status: "answered",
    });
    expect(reopenBtwTurn()?.id).toBe(answered.id);

    // Real answer followed by a failed turn -> reopens on the last real answer
    const laterFail = startBtwTurn("Later fail");
    completeBtwTurn(laterFail.id, {
      response: null,
      synthetic: false,
      status: "error",
      error: "timeout",
    });
    const reopenedAnswer = reopenBtwTurn();
    expect(reopenedAnswer?.id).toBe(answered.id);
    expect(listBtwTurns().at(-1)?.id).toBe(answered.id);

    // Pending turn takes precedence over an earlier answer
    const pending = startBtwTurn("In flight");
    expect(reopenBtwTurn()?.id).toBe(pending.id);
  });
});
