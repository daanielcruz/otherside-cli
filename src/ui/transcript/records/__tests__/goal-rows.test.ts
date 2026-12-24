import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordGoalVerdict } from "@/engine/queue/runtime/goal-verdict.ts";
import { recordGoalCommand } from "@/engine/queue/runtime.ts";
import { _resetGoalsForTesting } from "@/engine/queue/state.ts";
import { createGoalEventHandlers } from "@/engine/queue/turn/goal-events.ts";
import { loadSessionForResume, Session } from "@/engine/session/index.ts";
import type { TranscriptEntry, TranscriptWrite } from "@/engine/session/record/types.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { GoalVerdict } from "@/kernel/std/types/goal-verdict.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const VERDICTS: GoalVerdict[] = [
  { outcome: "not_met", condition: "ship it", iteration: 1, reason: "tests fail\nmore detail" },
  { outcome: "met", condition: "ship it", iteration: 2, reason: "done", durationMs: 1, tokens: 9 },
  { outcome: "failed", condition: "square circle", iteration: 1, reason: "contradiction" },
];

function withoutId(entry: TranscriptEntry): Omit<TranscriptEntry, "id"> {
  const { id: _id, ...rest } = entry;
  return rest;
}

describe("goal rows after resume", () => {
  let base: string;
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "goal-rows-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
    _resetGoalsForTesting();
  });

  afterEach(() => {
    _resetGoalsForTesting();
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    removeScratch(base);
  });

  it("replays exactly the rows the live session painted, and nothing for set or clear", async () => {
    const session = new Session("goal-rows-session", base);
    let live: readonly TranscriptEntry[] = [];
    const handlers = createGoalEventHandlers({
      session,
      setTranscript: (value: TranscriptWrite) => {
        live = typeof value === "function" ? value(live) : value;
      },
      turnHadVisibleOutputRef: { current: false },
      settleLiveReply: async () => {},
    });

    await recordGoalCommand(session, "ship it");
    for (const verdict of VERDICTS) {
      const event = await recordGoalVerdict(session, verdict);
      if (event.kind === "goal_verdict") await handlers.goal_verdict(event);
    }
    await recordGoalCommand(session, "clear");

    const { tailRecords } = await loadSessionForResume(session.id, base);
    const replayed = sessionRecordsToTranscript(tailRecords);

    expect(replayed.map(withoutId)).toEqual(live.map(withoutId));
    expect(replayed.map((entry) => entry.goalVerdict)).toEqual(VERDICTS);
  });
});
