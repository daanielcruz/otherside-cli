import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { previewItems } from "../describe.ts";
import { discoverProjects, findRow } from "../discovery.ts";
import { type ImportPreview, previewImport } from "../preview.ts";
import { agentStoreLocation } from "../source.ts";
import { buildExternalStore, type ExternalStoreFixture } from "./fixtures/external-store.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");

let home: string;
let fixture: ExternalStoreFixture;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "import-preview-"));
  fixture = buildExternalStore({ home, now: NOW });
});

afterEach(() => {
  removeScratch(home);
});

async function preview(handle: string): Promise<ImportPreview> {
  const location = agentStoreLocation({}, home);
  const row = findRow(await discoverProjects(location, NOW), handle);
  if (row === undefined) throw new Error(`no row for ${handle}`);
  return previewImport({ location, row, now: NOW });
}

function item(previewed: ImportPreview, id: string) {
  return previewItems(previewed).find((each) => each.id === id);
}

describe("previewImport", () => {
  it("plans every session with its folder files and counts what each holds", async () => {
    const shop = await preview(fixture.directories.shop);
    expect(shop.sessions.map((plan) => plan.action)).toEqual(["import", "import", "import"]);
    const rich = shop.sessions.find((plan) => plan.id === fixture.sessions.rich.id);
    expect(rich?.subagentTranscripts).toBe(1);
    expect(rich?.toolResultFiles).toBe(2);
    expect(
      rich?.sidecars.map((file) => file.target.split(/[\\/]/).slice(-2).join("/")).sort(),
    ).toEqual([
      "subagents/agent-a1b2c3d4e5f60718.jsonl",
      "subagents/agent-a1b2c3d4e5f60718.meta.json",
      "tool-results/toolu_r4.png",
      "tool-results/toolu_r5.txt",
    ]);
    expect(rich?.scan.promptImages).toBe(1);
    expect(rich?.scan.resultImages).toBe(1);
    expect(rich?.scan.reasoningSteps).toBe(2);
    expect(rich?.scan.reasoningWithText).toBe(1);
    expect(rich?.scan.reportedCostUsd).toBe(1.25);
    expect(rich?.scan.unknownKinds).toEqual({ "zz-future-kind": 1 });
    expect(rich?.scan.permissionModes).toEqual(["bypassPermissions"]);
  });

  it("counts usage once per response however many lines repeat it", async () => {
    const shop = await preview(fixture.directories.shop);
    const rich = shop.sessions.find((plan) => plan.id === fixture.sessions.rich.id);
    expect(rich?.scan.usage.input).toBe(120 + 80 + 60 + 40 + 30 + 50 + 70 + 20 + 25);
  });

  it("copies a torn session only up to its last complete line", async () => {
    const shop = await preview(fixture.directories.shop);
    const torn = shop.sessions.find((plan) => plan.id === fixture.sessions.torn.id);
    expect(torn?.scan.incompleteTail).toBe(true);
    expect(torn?.main.bytes).toBeLessThan(torn?.sourceBytes ?? 0);
    expect(item(shop, "incomplete")?.title).toBe("An unfinished last line in 1 session");
  });

  it("names every skipped and later category with its reason", async () => {
    const shop = await preview(fixture.directories.shop);
    expect(item(shop, "unknown-kinds")?.detail).toBe("kept in the file: zz-future-kind");
    expect(item(shop, "requests")?.title).toBe("Request records inside sessions (3)");
    expect(item(shop, "modes")?.detail).toContain("sessions open in your current mode");
    expect(item(shop, "rewind")?.title).toBe("Code-rewind snapshots (2)");
    expect(item(shop, "plans")?.title).toBe("1 plan");
    expect(item(shop, "newer-version")?.title).toContain("1 line");
    expect(item(shop, "reasoning")?.title).toContain("(1 of 2 steps)");
    expect(item(shop, "usage")?.title).toContain("$1.25");
    expect(item(shop, "hooks")?.title).toBe("1 hook");
    expect(item(shop, "permissions")?.title).toBe("2 permission rules");
    expect(item(shop, "mcp")?.title).toBe("1 MCP server");
  });

  it("marks a project whose directory is gone as read-only history", async () => {
    const gone = await preview(fixture.directories.gone);
    expect(gone.readOnly).toBe(true);
    expect(item(gone, "read-only")?.title).toBe("Folder not found: imported as history");
  });

  it.skipIf(process.platform === "win32")(
    "offers nothing for a project whose folder is not confirmed",
    async () => {
      const location = agentStoreLocation({}, home);
      const rows = await discoverProjects(location, NOW);
      const ambiguous = rows.find((row) => row.directoryState === "ambiguous");
      if (ambiguous === undefined) throw new Error("no ambiguous row");
      const previewed = await previewImport({ location, row: ambiguous, now: NOW });
      expect(previewed.directory).toBeNull();
      expect(previewItems(previewed).map((each) => each.id)).toEqual(["directory"]);
    },
  );

  it("changes its digest when the source changes", async () => {
    const before = await preview(fixture.directories.shop);
    expect(await preview(fixture.directories.shop)).toHaveProperty("digest", before.digest);
    appendFileSync(fixture.sessions.compacted.path, `${JSON.stringify({ type: "ai-title" })}\n`);
    expect((await preview(fixture.directories.shop)).digest).not.toBe(before.digest);
  });

  it("writes nothing", async () => {
    const listing = (): string[] =>
      existsSync(configRoot())
        ? readdirSync(configRoot(), { recursive: true }).map(String).sort()
        : [];
    const before = listing();
    await preview(fixture.directories.shop);
    expect(listing()).toEqual(before);
  });
});
