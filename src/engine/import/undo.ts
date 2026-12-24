import { rm } from "node:fs/promises";
import { dirname } from "node:path";
import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { readLedger, withLedgerLock, writeLedger } from "./ledger.ts";
import { hashStoreFile, removeEmptyDirectories, storePath } from "./store-files.ts";

export interface UndoResult {
  readonly directory: string;
  readonly sessions: number;
  readonly removedFiles: number;
  /** Files changed here since the import: kept, named relative to the store. */
  readonly keptFiles: readonly string[];
  /** Native sessions continued from an imported one: never removed. */
  readonly continuations: number;
}

/**
 * Removes what the project's ledger lists, and only that: a file is deleted
 * only while it still hashes to what the import wrote. The ledger stays, empty,
 * as the record that the project was imported and undone.
 */
export async function undoImport(directory: string, now: number = Date.now()): Promise<UndoResult> {
  return withLedgerLock(directory, async () => {
    const ledger = readLedger(directory);
    if (ledger === null || ledger.items.length === 0) {
      return { directory, sessions: 0, removedFiles: 0, keptFiles: [], continuations: 0 };
    }
    let removedFiles = 0;
    const keptFiles: string[] = [];
    for (const session of ledger.items) {
      for (const file of session.files) {
        const path = storePath(file.target);
        const sha = await hashStoreFile(path);
        if (sha === null) continue;
        if (sha !== file.sha256) {
          keptFiles.push(file.target);
          continue;
        }
        await rm(path, { force: true });
        removedFiles += 1;
        await removeEmptyDirectories(dirname(path), configRoot());
      }
    }
    writeLedger({
      ...ledger,
      runs: [
        ...ledger.runs,
        { kind: "undo", at: new Date(now).toISOString(), client: `otherside ${OTHERSIDE_VERSION}` },
      ],
      items: [],
    });
    return {
      directory,
      sessions: ledger.items.length,
      removedFiles,
      keptFiles,
      continuations: ledger.continuations.length,
    };
  });
}
