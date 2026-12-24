import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { discoverProjects, findRow } from "../discovery.ts";
import { previewImport } from "../preview.ts";
import { agentStoreLocation } from "../source.ts";
import type { ImportRow, ImportSourceLocation } from "../types.ts";
import { buildExternalStore, type ExternalStoreFixture } from "./fixtures/external-store.ts";

/** A fixture store in a disposable home, with this client's store in a folder of its own. */
export interface ImportHarness {
  readonly home: string;
  readonly fixture: ExternalStoreFixture;
  readonly location: ImportSourceLocation;
  readonly configDir: string;
  row(handle: string): Promise<ImportRow>;
  digest(handle: string): Promise<string>;
  dispose(): void;
}

export function createImportHarness(now: number): ImportHarness {
  const home = mkdtempSync(join(tmpdir(), "import-store-"));
  const configDir = join(home, ".client-store");
  mkdirSync(configDir, { recursive: true });
  const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  const fixture = buildExternalStore({ home, now });
  const location = agentStoreLocation({}, home);
  const row = async (handle: string): Promise<ImportRow> => {
    const found = findRow(await discoverProjects(location, now), handle);
    if (found === undefined) throw new Error(`no row for ${handle}`);
    return found;
  };
  return {
    home,
    fixture,
    location,
    configDir,
    row,
    digest: async (handle) =>
      (await previewImport({ location, row: await row(handle), now })).digest,
    dispose: () => {
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(home);
    },
  };
}

export interface SnapshotOptions {
  /** Paths relative to the root that are left out. */
  skip?: (path: string) => boolean;
  /** Record size and time instead of bytes, for trees holding files nobody may open. */
  statOnly?: boolean;
}

/** Every file under `root`, for before/after comparisons. */
export function treeSnapshot(root: string, options: SnapshotOptions = {}): Record<string, string> {
  const skip = options.skip ?? (() => false);
  const out: Record<string, string> = {};
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const inside = relative(root, path);
      if (skip(inside)) continue;
      const info = statSync(path);
      if (info.isDirectory()) {
        out[`${inside}/`] = "";
        walk(path);
      } else {
        out[inside] = options.statOnly
          ? `${info.size}:${info.mtimeMs}:${info.mode}`
          : readFileSync(path).toString("base64");
      }
    }
  };
  walk(root);
  return out;
}
