import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { listSessions } from "@/engine/session/listing.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { loadSessionForResume } from "@/engine/session/resume-load.ts";
import { loadSubagentTranscript } from "@/engine/session/transcript/subagent-transcript.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import { applyImport } from "../apply.ts";
import { createImportHarness, type ImportHarness } from "./store-fixture.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");

let harness: ImportHarness;

beforeEach(async () => {
  harness = createImportHarness(NOW);
  const handle = harness.fixture.directories.shop;
  await applyImport({
    location: harness.location,
    row: await harness.row(handle),
    digest: await harness.digest(handle),
    now: NOW,
  });
});

afterEach(() => {
  harness.dispose();
});

function inputTokens(records: readonly SessionRecord[]): number {
  return records.reduce(
    (sum, record) =>
      record.type === "assistant_message" ? sum + (record.usage?.input_tokens ?? 0) : sum,
    0,
  );
}

describe("reading an imported session", () => {
  it("follows the live branch, keeps parallel results and leaves the rewound branch out", async () => {
    const { rich } = harness.fixture.sessions;
    const load = await loadSessionForResume(rich.id, rich.cwd);
    const text = JSON.stringify(load.records);
    expect(text).toContain("Dropdown added.");
    expect(text).not.toContain("Slider added.");
    const results = load.records.flatMap((record) =>
      record.type === "tool_result" ? [record.call_id] : [],
    );
    expect(results).toEqual([
      "toolu_r1",
      "toolu_r2",
      "toolu_r3",
      "toolu_r4",
      "toolu_r5",
      "toolu_r6",
    ]);
    expect(JSON.stringify(sessionRecordsToMessages(load.modelRecords))).not.toContain("slider");
  });

  it("keeps images from prompts and from tool results, on screen and for the model", async () => {
    const { rich } = harness.fixture.sessions;
    const load = await loadSessionForResume(rich.id, rich.cwd);
    const prompt = load.records.find(
      (record) => record.type === "user_message" && record.content === "match this mockup",
    );
    expect(prompt?.type === "user_message" ? prompt.inlineImages?.length : 0).toBe(1);
    const screenshot = load.records.find(
      (record) => record.type === "tool_result" && record.call_id === "toolu_r4",
    );
    expect(JSON.stringify(screenshot)).toContain('"type":"image"');
    const messages = JSON.stringify(sessionRecordsToMessages(load.modelRecords));
    expect(messages.match(/"type":"image"/g)?.length).toBe(2);
  });

  it("shows reasoning text where it was stored and carries no signature", async () => {
    const { rich } = harness.fixture.sessions;
    const load = await loadSessionForResume(rich.id, rich.cwd);
    const thinking = load.records.flatMap((record) =>
      record.type === "assistant_message" && record.thinking ? [record.thinking] : [],
    );
    expect(thinking).toEqual(["The filter belongs in the catalog module."]);
    expect(JSON.stringify(load.records)).not.toContain("thinkingSignature");
    expect(JSON.stringify(sessionRecordsToMessages(load.modelRecords))).not.toContain("signature");
  });

  it("counts each response's usage once", async () => {
    const { rich } = harness.fixture.sessions;
    const load = await loadSessionForResume(rich.id, rich.cwd);
    expect(inputTokens(load.records)).toBe(120 + 80 + 60 + 40 + 30 + 50 + 70 + 25);
  });

  it("reads a compaction summary as the boundary's summary, not as a prompt", async () => {
    const { compacted } = harness.fixture.sessions;
    const load = await loadSessionForResume(compacted.id, compacted.cwd);
    const mark = load.records.find((record) => record.type === "compaction_mark");
    expect(mark?.type === "compaction_mark" ? String(mark.summary_ref) : "").toContain(
      "checkout with a coupon field",
    );
    const prompts = load.records.flatMap((record) =>
      record.type === "user_message" ? [record.content] : [],
    );
    expect(prompts).toEqual(["now validate the coupon"]);
  });

  it("opens a subagent transcript with its turns and usage counted once", async () => {
    const { fixture } = harness;
    const records = await loadSubagentTranscript({
      cwd: fixture.directories.shop,
      sessionId: fixture.sessions.rich.id,
      forkId: fixture.subagentId,
    });
    expect(records.map((record) => record.type)).toContain("tool_result");
    expect(JSON.stringify(records)).toContain("The layouts match except for spacing.");
    expect(inputTokens(records)).toBe(5 + 6);
  });

  it("previews each session in the resume list by its first prompt", async () => {
    const { fixture } = harness;
    const page = await listSessions({ cwd: fixture.directories.shop, after: null, limit: 10 });
    const torn = page.sessions.find((session) => session.stat.id === fixture.sessions.torn.id);
    expect(torn?.preview).toBe("run the test suite");
  });
});
