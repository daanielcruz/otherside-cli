import { existsSync, statSync } from "node:fs";
import { rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { configRoot, projectPath } from "@/kernel/std/fs/paths.ts";
import { mkdirSecure } from "@/kernel/std/fs/secure-fs.ts";
import { ImportRefusedError } from "./apply.ts";
import {
  type LedgerSession,
  ledgerPathFor,
  readLedger,
  withLedgerLock,
  writeLedger,
} from "./ledger.ts";
import { removeEmptyDirectories, storePath } from "./store-files.ts";

const PRIVATE_DIR_MODE = 0o700;

export interface RelocateResult {
  readonly from: string;
  readonly to: string;
  readonly sessions: number;
  readonly files: number;
}

/**
 * Re-homes an imported project to the directory it lives in now: its copies move
 * to that directory's session folder and the ledger follows them. The source
 * store is not touched.
 */
export async function relocateImport(from: string, to: string): Promise<RelocateResult> {
  if (!isDirectory(to)) throw new ImportRefusedError(`Not a folder: ${to}`);
  if (from === to) throw new ImportRefusedError("The project already lives there.");
  if (readLedger(to) !== null) {
    throw new ImportRefusedError(`Another import already uses ${to}.`);
  }
  return withLedgerLock(from, () =>
    withLedgerLock(to, async () => {
      const ledger = readLedger(from);
      if (ledger === null || ledger.items.length === 0) {
        throw new ImportRefusedError("Nothing imported for this project.");
      }
      const fromRoot = relative(configRoot(), projectPath(from));
      const toRoot = relative(configRoot(), projectPath(to));
      const moves = ledger.items.flatMap((session) =>
        session.files.map((file) => ({
          from: file.target,
          to: rehome(file.target, fromRoot, toRoot),
        })),
      );
      for (const move of moves) {
        if (move.from !== move.to && existsSync(storePath(move.to))) {
          throw new ImportRefusedError(`A session file already exists there: ${move.to}`);
        }
      }
      for (const move of moves) {
        if (move.from === move.to || !existsSync(storePath(move.from))) continue;
        mkdirSecure(dirname(storePath(move.to)), PRIVATE_DIR_MODE);
        await rename(storePath(move.from), storePath(move.to));
        await removeEmptyDirectories(dirname(storePath(move.from)), configRoot());
      }
      writeLedger({
        ...ledger,
        project: { ...ledger.project, directory: to },
        items: ledger.items.map((session) => rehomeSession(session, fromRoot, toRoot)),
      });
      await rm(ledgerPathFor(from), { force: true });
      return { from, to, sessions: ledger.items.length, files: moves.length };
    }),
  );
}

function rehome(target: string, fromRoot: string, toRoot: string): string {
  const inside = relative(fromRoot, target);
  return inside.startsWith("..") ? target : join(toRoot, inside);
}

function rehomeSession(session: LedgerSession, fromRoot: string, toRoot: string): LedgerSession {
  return {
    ...session,
    files: session.files.map((file) => ({
      ...file,
      target: rehome(file.target, fromRoot, toRoot),
    })),
  };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
