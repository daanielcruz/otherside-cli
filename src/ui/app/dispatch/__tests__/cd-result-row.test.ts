import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CATALOG } from "@/commands/index.ts";
import type { Agent } from "@/engine/queue/index.ts";
import { Session } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import { createApplySlashResult } from "@/ui/app/dispatch/slash-result.ts";

let base: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "cd-result-row-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(base, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(base);
});

describe("the /cd result", () => {
  it.each([
    ["/cd sub", "Moved to /fixture/work/sub"],
    ["/cd nope", "Couldn't find a directory at /fixture/work/nope."],
    ["/cd .", "Already in /fixture/work."],
  ])("reads under the typed %s line", async (typed, feedback) => {
    const entries = await applyCdResult(typed, feedback);

    expect(entries.map(({ kind, text }) => ({ kind, text }))).toEqual([
      { kind: "user", text: typed },
      { kind: "command_output", text: feedback },
    ]);
  });
});

async function applyCdResult(typed: string, feedback: string): Promise<readonly TranscriptEntry[]> {
  const command = CATALOG.find((entry) => entry.name === "cd");
  if (command === undefined) throw new Error("cd command missing from catalog");
  let entries: readonly TranscriptEntry[] = [];
  let ids = 0;
  const broker = {
    read: () => ({ provider: "codex", model: "gpt-6.1-terra", permissionMode: "default" }),
  } as unknown as Broker;
  const apply = createApplySlashResult({
    runSkill: async () => {},
    runningRef: { current: false },
    applyPendingChange: () => {},
    nextTranscriptId: (prefix) => `${prefix}_${++ids}`,
    setTranscript: (value) => {
      entries = typeof value === "function" ? value(entries) : value;
    },
    agent: {} as unknown as Agent,
    runSubmittedTurnRef: { current: async () => {} },
    transcriptBatch: makeMacrotaskBatch(),
    session: new Session("cd-result-row", base),
    broker,
    afterTurn: (work) => work(),
  });
  await apply({ kind: "instant", command, feedback }, `${typed}  `);
  return entries;
}
