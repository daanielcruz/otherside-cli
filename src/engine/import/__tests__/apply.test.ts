import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { listSessions } from "@/engine/session/listing.ts";
import { configRoot, projectPath } from "@/kernel/std/fs/paths.ts";
import { applyImport, ImportRefusedError } from "../apply.ts";
import { readLedger } from "../ledger.ts";
import { relocateImport } from "../relocate.ts";
import { AGENT_STORE_LABEL } from "../source.ts";
import { undoImport } from "../undo.ts";
import { createImportHarness, type ImportHarness, treeSnapshot } from "./store-fixture.ts";

const NOW = Date.parse("2026-11-12T12:00:00.000Z");

let harness: ImportHarness;

beforeEach(() => {
  harness = createImportHarness(NOW);
});

afterEach(() => {
  harness.dispose();
});

async function importProject(handle: string, now = NOW) {
  const row = await harness.row(handle);
  return applyImport({
    location: harness.location,
    row,
    digest: await harness.digest(handle),
    now,
  });
}

function setTreeWritable(root: string, writable: boolean): void {
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
    }
    chmodSync(dir, writable ? 0o755 : 0o555);
  };
  walk(root);
}

describe("applyImport", () => {
  it("copies every session file byte for byte and records each one with its hash", async () => {
    const { fixture } = harness;
    const result = await importProject(fixture.directories.shop);
    expect(result.imported).toBe(3);
    const rich = fixture.sessions.rich;
    const target = join(projectPath(fixture.directories.shop), `${rich.id}.jsonl`);
    expect(readFileSync(target)).toEqual(readFileSync(rich.path));
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
      expect(statSync(projectPath(fixture.directories.shop)).mode & 0o777).toBe(0o700);
    }
    const toolResult = join(
      projectPath(fixture.directories.shop),
      rich.id,
      "tool-results",
      "toolu_r5.txt",
    );
    expect(readFileSync(toolResult)).toEqual(readFileSync(fixture.toolResultFile));
    const ledger = readLedger(fixture.directories.shop);
    expect(ledger?.items.map((item) => item.sourceId).sort()).toEqual(
      [rich.id, fixture.sessions.compacted.id, fixture.sessions.torn.id].sort(),
    );
    expect(ledger?.items.find((item) => item.sourceId === rich.id)?.files).toHaveLength(5);
    expect(result.unknownKinds).toEqual({ "zz-future-kind": 1 });
  });

  it("copies a torn session up to its last complete line", async () => {
    const { fixture } = harness;
    await importProject(fixture.directories.shop);
    const target = join(projectPath(fixture.directories.shop), `${fixture.sessions.torn.id}.jsonl`);
    const copied = readFileSync(target, "utf8");
    expect(copied.endsWith("\n")).toBe(true);
    expect(readFileSync(fixture.sessions.torn.path, "utf8").startsWith(copied)).toBe(true);
  });

  it("refuses when the source changed after the preview", async () => {
    const { fixture } = harness;
    const row = await harness.row(fixture.directories.shop);
    const digest = await harness.digest(fixture.directories.shop);
    appendFileSync(fixture.sessions.compacted.path, `${JSON.stringify({ type: "ai-title" })}\n`);
    await expect(
      applyImport({ location: harness.location, row, digest, now: NOW }),
    ).rejects.toThrow(ImportRefusedError);
    expect(existsSync(projectPath(fixture.directories.shop))).toBe(false);
  });

  it("reads a source it cannot write, and never writes outside this client's store", async () => {
    const { fixture } = harness;
    const before = treeSnapshot(fixture.storeRoot, { statOnly: true });
    setTreeWritable(fixture.storeRoot, false);
    try {
      await importProject(fixture.directories.shop);
    } finally {
      setTreeWritable(fixture.storeRoot, true);
    }
    expect(treeSnapshot(fixture.storeRoot, { statOnly: true })).toEqual(before);
    const outside = readdirSync(harness.home).filter((name) => name !== ".client-store");
    expect(outside.sort()).toEqual([".claude", ".claude.json", "work"]);
  });

  it("brings nothing on a second import of an unchanged project", async () => {
    const { fixture } = harness;
    await importProject(fixture.directories.shop);
    const ledgerBefore = readLedger(fixture.directories.shop);
    const treeBefore = treeSnapshot(configRoot(), { skip: (path) => path.startsWith("imports") });
    const again = await importProject(fixture.directories.shop, NOW + 1000);
    expect(again.imported).toBe(0);
    expect(again.unchanged).toBe(3);
    expect(again.files).toBe(0);
    expect(treeSnapshot(configRoot(), { skip: (path) => path.startsWith("imports") })).toEqual(
      treeBefore,
    );
    expect(readLedger(fixture.directories.shop)?.items).toEqual(ledgerBefore?.items ?? []);
    expect((await harness.row(fixture.directories.shop)).status).toBe("imported");
  });

  it("replaces one copy when its source grew, and keeps a copy whose source was pruned", async () => {
    const { fixture } = harness;
    await importProject(fixture.directories.shop);
    appendFileSync(
      fixture.sessions.compacted.path,
      `${JSON.stringify({ type: "ai-title", aiTitle: "x" })}\n`,
    );
    rmSync(fixture.sessions.torn.path);
    const row = await harness.row(fixture.directories.shop);
    expect(row.status).toBe("updated");
    const result = await importProject(fixture.directories.shop, NOW + 1000);
    expect(result.refreshed).toBe(1);
    expect(result.imported).toBe(0);
    const compacted = join(
      projectPath(fixture.directories.shop),
      `${fixture.sessions.compacted.id}.jsonl`,
    );
    expect(readFileSync(compacted)).toEqual(readFileSync(fixture.sessions.compacted.path));
    expect(
      existsSync(join(projectPath(fixture.directories.shop), `${fixture.sessions.torn.id}.jsonl`)),
    ).toBe(true);
    const torn = readLedger(fixture.directories.shop)?.items.find(
      (item) => item.sourceId === fixture.sessions.torn.id,
    );
    expect(torn?.state).toBe("source-gone");
  });

  it("never overwrites a session already here under the same id", async () => {
    const { fixture } = harness;
    const target = join(projectPath(fixture.directories.gone), `${fixture.sessions.gone.id}.jsonl`);
    mkdirSync(projectPath(fixture.directories.gone), { recursive: true });
    writeFileSync(target, "native\n");
    const result = await importProject(fixture.directories.gone);
    expect(result.conflicts).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("native\n");
  });
});

describe("undoImport", () => {
  it("leaves this client's store as it was before the import, apart from the ledger", async () => {
    const { fixture } = harness;
    const skip = (path: string): boolean => path.startsWith("imports");
    const before = treeSnapshot(configRoot(), { skip });
    await importProject(fixture.directories.shop);
    const result = await undoImport(fixture.directories.shop);
    expect(result.sessions).toBe(3);
    expect(result.keptFiles).toEqual([]);
    expect(treeSnapshot(configRoot(), { skip })).toEqual(before);
    const row = await harness.row(fixture.directories.shop);
    expect(row.status).toBe("undone");
  });

  it("keeps a file changed since the import and names it", async () => {
    const { fixture } = harness;
    await importProject(fixture.directories.shop);
    const target = join(projectPath(fixture.directories.shop), `${fixture.sessions.rich.id}.jsonl`);
    appendFileSync(target, "{}\n");
    const result = await undoImport(fixture.directories.shop);
    expect(result.keptFiles).toHaveLength(1);
    expect(existsSync(target)).toBe(true);
  });
});

describe("imported sessions in the resume list", () => {
  it("lists them under their project, marked imported, and not under a project sharing its folder name", async () => {
    const { fixture } = harness;
    await importProject(fixture.directories.collisionDash);
    await importProject(fixture.directories.collisionNested);
    const dash = await listSessions({
      cwd: fixture.directories.collisionDash,
      after: null,
      limit: 10,
    });
    expect(dash.sessions.map((session) => session.stat.id)).toEqual([
      fixture.sessions.collisionDash.id,
    ]);
    expect(dash.sessions[0]?.importedFrom).toBe(AGENT_STORE_LABEL);
  });
});

describe("relocateImport", () => {
  it("re-homes a project whose folder is gone and keeps it matched to its source", async () => {
    const { fixture } = harness;
    await importProject(fixture.directories.gone);
    const destination = fixture.directories.notes;
    await relocateImport(fixture.directories.gone, destination);
    const moved = join(projectPath(destination), `${fixture.sessions.gone.id}.jsonl`);
    expect(readFileSync(moved)).toEqual(readFileSync(fixture.sessions.gone.path));
    expect(existsSync(projectPath(fixture.directories.gone))).toBe(false);
    const row = await harness.row(fixture.directories.gone);
    expect(row.directory).toBe(destination);
    expect(row.status).toBe("imported");
    const listed = await listSessions({ cwd: destination, after: null, limit: 10 });
    expect(listed.sessions.map((session) => session.stat.id)).toEqual([fixture.sessions.gone.id]);
  });
});
