import { describe, expect, it } from "bun:test";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { entryLines } from "@/ui/transcript/string-view-transcript.ts";

const WIDTH = 140;

function rows(verdict: GoalVerdict, presentation: TranscriptPresentation): string[] {
  return entryLines({ kind: "goal_status", verdict }, WIDTH, presentation).map((row) =>
    stripAnsi(row).trimEnd(),
  );
}

const notMet: GoalVerdict = {
  outcome: "not_met",
  condition: "OFFLINE_NOT_MET_CONDITION",
  iteration: 1,
  reason: "Still lacks transcript evidence.\nSECOND_REASON_LINE",
};

const met: GoalVerdict = {
  outcome: "met",
  condition: "Transcript contains DONE",
  iteration: 1,
  reason: "The transcript contains DONE.",
  durationMs: 400,
  tokens: 26,
};

const failed: GoalVerdict = {
  outcome: "failed",
  condition: "Produce a square circle",
  iteration: 1,
  reason: "A square circle is self-contradictory.",
  durationMs: 2_000,
  tokens: 1_500,
};

describe("goal verdict rows", () => {
  it("keeps an unmet check to one line without the condition or reason", () => {
    expect(rows(notMet, "compact")).toEqual(["◯ Goal not yet met… continuing"]);
  });

  it("shows the condition and the whole reason in the detailed reading", () => {
    expect(rows(notMet, "detailed")).toEqual([
      "◯ Goal not yet met… continuing",
      "  Goal: OFFLINE_NOT_MET_CONDITION",
      "  Reason: Still lacks transcript evidence.",
      "  SECOND_REASON_LINE",
    ]);
  });

  it("reports what an achieved goal spent and keeps its reason for the detailed reading", () => {
    expect(rows(met, "compact")).toEqual(["✔ Goal achieved (0s · 1 turn · 26 tokens)"]);
    expect(rows(met, "detailed")).toEqual([
      "✔ Goal achieved (0s · 1 turn · 26 tokens)",
      "  Goal: Transcript contains DONE",
      "  Reason: The transcript contains DONE.",
    ]);
  });

  it("shows why a goal could not be achieved in every reading", () => {
    expect(rows(failed, "compact")).toEqual([
      "✘ Goal could not be achieved (2s · 1 turn · 1.5k tokens)",
      "  A square circle is self-contradictory.",
    ]);
    expect(rows(failed, "detailed")).toEqual([
      "✘ Goal could not be achieved (2s · 1 turn · 1.5k tokens)",
      "  A square circle is self-contradictory.",
      "  Goal: Produce a square circle",
    ]);
  });

  it("counts turns in the plural past the first", () => {
    expect(rows({ ...met, iteration: 3 }, "compact")).toEqual([
      "✔ Goal achieved (0s · 3 turns · 26 tokens)",
    ]);
  });
});
