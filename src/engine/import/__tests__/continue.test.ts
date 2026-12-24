import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { FOREIGN_PRODUCER_ACCOUNT } from "@/engine/session/record/foreign-line.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { ownSpendSessionFiles } from "@/engine/session/usage/own-spend-files.ts";
import { projectPath } from "@/kernel/std/fs/paths.ts";
import { applyImport, ImportRefusedError } from "../apply.ts";
import { continueImportedSession } from "../continue.ts";
import { readLedger } from "../ledger.ts";
import { undoImport } from "../undo.ts";
import { createImportHarness, type ImportHarness } from "./store-fixture.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");

let harness: ImportHarness;

beforeEach(async () => {
  harness = createImportHarness(NOW);
  for (const handle of [harness.fixture.directories.shop, harness.fixture.directories.gone]) {
    await applyImport({
      location: harness.location,
      row: await harness.row(handle),
      digest: await harness.digest(handle),
      now: NOW,
    });
  }
});

afterEach(() => {
  harness.dispose();
});

describe("continueImportedSession", () => {
  it("continues in a native copy of the live branch and leaves the import as it was", async () => {
    const { fixture } = harness;
    const { rich } = fixture.sessions;
    const imported = join(projectPath(fixture.directories.shop), `${rich.id}.jsonl`);
    const { sessionId, created } = await continueImportedSession(rich.id, NOW);
    expect(created).toBe(true);
    expect(sessionId).not.toBe(rich.id);
    expect(readFileSync(imported)).toEqual(readFileSync(rich.path));

    const copyText = readFileSync(sessionPathForCwd(fixture.directories.shop, sessionId), "utf8");
    const lines = copyText
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.every((line) => "_os" in line)).toBe(true);
    expect(copyText).not.toContain("Slider added.");
    expect(copyText).not.toContain("signature");
    expect(copyText).not.toContain("c2lnbmF0dXJl");

    const copy = await loadSessionForResume(sessionId, fixture.directories.shop);
    const text = JSON.stringify(copy.records);
    expect(text).toContain("Dropdown added.");
    expect(text).not.toContain("Slider added.");
    expect(copy.records.find((record) => record.type === "session_meta")).toMatchObject({
      remoteEnabled: false,
    });
  });

  it("sends no reasoning a provider could replay and no usage of the source", async () => {
    const { fixture } = harness;
    const { sessionId } = await continueImportedSession(fixture.sessions.rich.id, NOW);
    const copy = await loadSessionForResume(sessionId, fixture.directories.shop);
    const blocks = sessionRecordsToMessages(copy.modelRecords).flatMap(
      (message) => message.content,
    );
    const thinking = blocks.filter((block) => block.type === "thinking");
    expect(thinking.length).toBeGreaterThan(0);
    for (const block of thinking) {
      expect(block).not.toHaveProperty("signature");
      expect(block).toHaveProperty("producedAccount", FOREIGN_PRODUCER_ACCOUNT);
    }
    expect(copy.records.some((record) => record.type === "assistant_message" && record.usage)).toBe(
      false,
    );
    const counted = ownSpendSessionFiles().map((ref) => ref.id);
    expect(counted).toContain(sessionId);
    expect(counted).not.toContain(fixture.sessions.rich.id);
  });

  it("pairs a tool call the source left unanswered with a result", async () => {
    const { fixture } = harness;
    const { sessionId } = await continueImportedSession(fixture.sessions.torn.id, NOW);
    const copy = await loadSessionForResume(sessionId, fixture.directories.shop);
    const messages = sessionRecordsToMessages(copy.modelRecords);
    expect(messages.at(-1)?.content.map((block) => block.type)).toEqual(["tool_result"]);
  });

  it("opens the same copy again until something is added to it", async () => {
    const { fixture } = harness;
    const first = await continueImportedSession(fixture.sessions.rich.id, NOW);
    const again = await continueImportedSession(fixture.sessions.rich.id, NOW);
    expect(again).toEqual({ sessionId: first.sessionId, created: false });
    appendFileSync(sessionPathForCwd(fixture.directories.shop, first.sessionId), "\n");
    const next = await continueImportedSession(fixture.sessions.rich.id, NOW);
    expect(next.created).toBe(true);
    expect(readLedger(fixture.directories.shop)?.continuations).toHaveLength(2);
  });

  it("keeps the copies when the import is undone", async () => {
    const { fixture } = harness;
    const { sessionId } = await continueImportedSession(fixture.sessions.rich.id, NOW);
    const result = await undoImport(fixture.directories.shop);
    expect(result.continuations).toBe(1);
    expect(readFileSync(sessionPathForCwd(fixture.directories.shop, sessionId), "utf8")).toContain(
      "Dropdown added.",
    );
  });

  it("refuses to continue history whose project folder is gone", async () => {
    await expect(continueImportedSession(harness.fixture.sessions.gone.id, NOW)).rejects.toThrow(
      ImportRefusedError,
    );
  });
});
