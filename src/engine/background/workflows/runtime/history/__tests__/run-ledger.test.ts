import { describe, expect, it } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { indexWorkflowRecords, WorkflowRunLedger } from "../run-ledger.ts";

async function withRunFolder(run: (folder: string) => Promise<void>): Promise<void> {
  const folder = await mkdtemp(join(tmpdir(), "otherside-run-ledger-"));
  try {
    await run(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

describe("WorkflowRunLedger", () => {
  it("recovers an empty index when no log exists", async () => {
    await withRunFolder(async (folder) => {
      expect((await new WorkflowRunLedger(folder).recoverIndex()).outputsByCacheKey.size).toBe(0);
    });
  });
  it("quarantines invalid envelopes and preserves the first success and every conflict", async () => {
    await withRunFolder(async (folder) => {
      await writeFile(
        join(folder, "journal.jsonl"),
        [
          JSON.stringify({ type: "result", key: "task", agentId: "first", result: 1 }),
          "null",
          "not json",
          JSON.stringify({ type: "result", key: "missing-value", agentId: "bad" }),
          JSON.stringify({ type: "result", key: "task", agentId: "second", result: 2 }),
          "",
        ].join("\n"),
      );
      const index = await new WorkflowRunLedger(folder).recoverIndex();
      expect(index.outputsByCacheKey.get("task")?.result).toBe(1);
      expect(index.conflicts.get("task")).toHaveLength(2);
      expect(index.outputsByCacheKey.has("missing-value")).toBe(false);
      expect(index.diagnostics.length).toBeGreaterThan(0);
      expect((await readdir(folder)).some((name) => name.includes("quarantine"))).toBe(true);
    });
  });
  it("isolates a torn tail before acknowledging the next success", async () => {
    await withRunFolder(async (folder) => {
      const torn = '{"type":"started","key":"unfinished';
      await writeFile(
        join(folder, "journal.jsonl"),
        `${JSON.stringify({ type: "result", key: "old", agentId: "a", result: false })}\n${torn}`,
      );
      const ledger = new WorkflowRunLedger(folder);
      await ledger.storeRecord({ type: "result", key: "new", agentId: "b", result: null });
      expect([...(await ledger.recoverIndex()).outputsByCacheKey.keys()]).toEqual(["old", "new"]);
      const quarantine = (await readdir(folder)).find((name) => name.includes("quarantine"))!;
      expect(await readFile(join(folder, quarantine), "utf8")).toBe(torn);
    });
  });
  it("serializes concurrent writers with monotonic frames and checksums", async () => {
    await withRunFolder(async (folder) => {
      const writers = [new WorkflowRunLedger(folder), new WorkflowRunLedger(folder)];
      await Promise.all(
        Array.from({ length: 120 }, (_, index) =>
          writers[index % 2]!.storeRecord({
            type: "result",
            key: `task-${index}`,
            agentId: `agent-${index}`,
            result: "x".repeat(2048),
          }),
        ),
      );
      const frames = (await readFile(join(folder, "journal.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(frames.map((frame) => frame.sequence)).toEqual(
        Array.from({ length: 120 }, (_, index) => index + 1),
      );
      expect(
        frames.every(
          (frame) =>
            frame.version === 6 &&
            frame.length === Buffer.byteLength(frame.payload) &&
            frame.checksum.length === 64,
        ),
      ).toBe(true);
      expect((await writers[0]!.recoverIndex()).outputsByCacheKey.size).toBe(120);
      frames[30].checksum = "corrupt";
      await writeFile(
        join(folder, "journal.jsonl"),
        `${frames.map((frame) => JSON.stringify(frame)).join("\n")}\n`,
      );
      expect((await writers[0]!.recoverIndex()).outputsByCacheKey.size).toBe(119);
    });
  });
  it("retries directory preparation after a failed write", async () => {
    await withRunFolder(async (folder) => {
      const blocked = join(folder, "blocked");
      await writeFile(blocked, "not a directory");
      const ledger = new WorkflowRunLedger(join(blocked, "run"));
      const record = { type: "started", key: "task", agentId: "agent" } as const;
      await expect(ledger.storeRecord(record)).rejects.toBeInstanceOf(Error);
      await rm(blocked);
      await ledger.storeRecord(record);
      expect((await ledger.recoverIndex()).dispatchesByCacheKey.size).toBe(1);
    });
  });
  it("replays all falsy successes but not terminal failures and deduplicates usage", () => {
    const index = indexWorkflowRecords([
      ...[null, false, 0, ""].map((value, index) => ({
        type: "succeeded" as const,
        taskId: `${index}`,
        attemptId: "attempt",
        agentId: "agent",
        value,
      })),
      {
        type: "failed",
        taskId: "failure",
        attemptId: "attempt",
        category: "refusal",
        message: "refused",
      },
      {
        type: "usage_delta",
        eventId: "usage",
        tokens: 10,
        route: { provider: "local", model: "stub" },
      },
      {
        type: "usage_delta",
        eventId: "usage",
        tokens: 10,
        route: { provider: "local", model: "stub" },
      },
    ]);
    expect(index.outputsByCacheKey.size).toBe(4);
    expect(index.events.filter((event) => event.type === "usage_delta")).toHaveLength(1);
  });
});
