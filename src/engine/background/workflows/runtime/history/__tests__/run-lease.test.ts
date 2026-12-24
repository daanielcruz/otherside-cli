import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireWorkflowRunLease, reserveWorkflowRun } from "../run-lease.ts";

test("reserves a run synchronously before asynchronous launch work", () => {
  const release = reserveWorkflowRun("fixture");
  expect(() => reserveWorkflowRun("fixture")).toThrow("active launch");
  release();
  reserveWorkflowRun("fixture")();
});
test("exclusive generations fence released writers and serialize racing resumes", async () => {
  const folder = await mkdtemp(join(tmpdir(), "workflow-lease-"));
  try {
    const contenders = await Promise.allSettled([
      acquireWorkflowRunLease(folder),
      acquireWorkflowRunLease(folder),
    ]);
    const winners = contenders.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    expect(winners).toHaveLength(1);
    const first = winners[0]!;
    await expect(acquireWorkflowRunLease(folder)).rejects.toThrow("live lease");
    await first.release();
    const next = await acquireWorkflowRunLease(folder);
    expect(next.generation).toBe(first.generation + 1);
    await expect(first.assertOwned()).rejects.toThrow("fenced");
    await next.release();
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
