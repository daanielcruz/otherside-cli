import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { runRetentionCleanup } from "@/engine/session/retention.ts";
import { projectPath } from "@/kernel/std/fs/paths.ts";
import { applyImport } from "../apply.ts";
import { createImportHarness, type ImportHarness } from "./store-fixture.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-12T12:00:00.000Z");

let harness: ImportHarness;

beforeEach(() => {
  harness = createImportHarness(NOW);
});

afterEach(() => {
  harness.dispose();
});

describe("retention of imported sessions", () => {
  it("ages an imported session from its import, so its folder survives the sweep that clears an old one's", async () => {
    const { fixture } = harness;
    const handle = fixture.directories.shop;
    const row = await harness.row(handle);
    await applyImport({
      location: harness.location,
      row,
      digest: await harness.digest(handle),
      now: NOW,
    });
    const rich = fixture.sessions.rich;
    const imported = join(projectPath(handle), `${rich.id}.jsonl`);
    const spilled = join(projectPath(handle), rich.id, "tool-results", "toolu_r5.txt");

    const nativeDir = projectPath(fixture.directories.notes);
    const nativeId = "11111111-2222-4333-8444-555555555555";
    const native = join(nativeDir, `${nativeId}.jsonl`);
    const nativeSpill = join(nativeDir, nativeId, "tool-results");
    mkdirSync(nativeSpill, { recursive: true });
    copyFileSync(rich.path, native);
    const old = new Date(rich.lastAt);
    for (const target of [native, nativeSpill, join(nativeDir, nativeId)]) {
      utimesSync(target, old, old);
    }

    await runRetentionCleanup(NOW + DAY_MS);

    expect(existsSync(imported)).toBe(true);
    expect(existsSync(spilled)).toBe(true);
    expect(existsSync(native)).toBe(true);
    expect(existsSync(nativeSpill)).toBe(false);
  });
});
