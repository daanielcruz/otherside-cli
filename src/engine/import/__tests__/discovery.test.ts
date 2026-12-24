import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { discoverProjects, findRow } from "../discovery.ts";
import { agentStoreLocation } from "../source.ts";
import type { ImportRow } from "../types.ts";
import { buildExternalStore, type ExternalStoreFixture } from "./fixtures/external-store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-11-12T12:00:00.000Z");

let home: string;
let fixture: ExternalStoreFixture;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "import-discovery-"));
  fixture = buildExternalStore({ home, now: NOW });
});

afterEach(() => {
  removeScratch(home);
});

async function rows(): Promise<ImportRow[]> {
  return discoverProjects(agentStoreLocation({}, home), NOW);
}

function rowFor(all: ImportRow[], handle: string): ImportRow {
  const row = findRow(all, handle);
  if (row === undefined) throw new Error(`no row for ${handle}`);
  return row;
}

describe("discoverProjects", () => {
  it("lists a project with its directory, session count, date range and size", async () => {
    const shop = rowFor(await rows(), fixture.directories.shop);
    expect(shop.directoryState).toBe("found");
    expect(shop.evidence).toBe("session-cwd");
    expect(shop.sessions.map((session) => session.id).sort()).toEqual(
      [fixture.sessions.rich.id, fixture.sessions.compacted.id, fixture.sessions.torn.id].sort(),
    );
    expect(shop.firstAt).toBeLessThanOrEqual(NOW - 89 * DAY_MS);
    expect(shop.lastAt).toBe(fixture.sessions.torn.lastAt);
    expect(shop.totalBytes).toBeGreaterThan(0);
    expect(shop.status).toBe("new");
    expect(shop.pendingSessions).toBe(3);
    expect(shop.oldestExpiresInDays).toBe(0);
  });

  it("keeps the recorded path of a project whose directory is gone", async () => {
    const gone = rowFor(await rows(), fixture.directories.gone);
    expect(gone.directory).toBe(fixture.directories.gone);
    expect(gone.directoryState).toBe("missing");
    expect(gone.sessions).toHaveLength(1);
  });

  it("splits a folder whose sessions started in different directories into one row each", async () => {
    const all = await rows();
    const dash = rowFor(all, fixture.directories.collisionDash);
    const nested = rowFor(all, fixture.directories.collisionNested);
    expect(dash.sourceFolder).toBe(nested.sourceFolder);
    expect(dash.sessions.map((session) => session.id)).toEqual([fixture.sessions.collisionDash.id]);
    expect(nested.sessions.map((session) => session.id)).toEqual([
      fixture.sessions.collisionNested.id,
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "names a memory-only folder by the store's project list, a probe, or neither",
    async () => {
      const all = await rows();
      const notes = rowFor(all, fixture.directories.notes);
      expect(notes.evidence).toBe("config-key");
      expect(notes.directoryState).toBe("found");
      expect(notes.memoryNotes).toBe(1);
      expect(notes.status).toBe("nothing");

      const probed = rowFor(all, fixture.directories.probed);
      expect(probed.evidence).toBe("probe");
      expect(probed.directoryState).toBe("guess");

      const ambiguous = all.find((row) =>
        row.candidates.includes(fixture.directories.ambiguousDash),
      );
      expect(ambiguous?.directoryState).toBe("ambiguous");
      expect(ambiguous?.directory).toBeNull();
      expect(ambiguous?.candidates).toEqual(
        [fixture.directories.ambiguousDash, fixture.directories.ambiguousNested].sort(),
      );
    },
  );

  it("puts rows with nothing to import last", async () => {
    const statuses = (await rows()).map((row) => row.status);
    const firstEmpty = statuses.indexOf("nothing");
    expect(firstEmpty).toBeGreaterThan(0);
    expect(statuses.slice(firstEmpty).every((status) => status === "nothing")).toBe(true);
  });

  it("reads no transcript past its head and never opens credential or backup files", async () => {
    const all = await rows();
    const text = JSON.stringify(all);
    expect(text).not.toContain("placeholder-not-a-secret");
    expect(text).not.toContain("person@example.test");
    expect(text).not.toContain("price filter");
  });
});
