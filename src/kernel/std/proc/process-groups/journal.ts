import { randomUUID } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";
import { configRoot } from "../../fs/paths.ts";
import { atomicWriteFileSync, mkdirSecure } from "../../fs/secure-fs.ts";
import { MAX_JOURNAL_BYTES } from "./constants.ts";
import { reportProcessGroupWarning } from "./report.ts";
import { readProcessRow, sameProcess } from "./table.ts";
import {
  GROUP_KINDS,
  type OwnedProcessGroup,
  type ProcessIdentity,
  type ProcessRow,
} from "./types.ts";

const processIdentity = z.object({ pid: z.number().int().min(2), started: z.string().min(1) });
const storedGroup = z.object({
  pgid: z.number().int().min(2),
  ownerId: z.string().nullable(),
  sessionId: z.string(),
  startedAt: z.number(),
  command: z.string(),
  kind: z.enum(GROUP_KINDS).default("command"),
  leaderStart: z.string().nullable(),
  marker: z.string().nullable().default(null),
  leaderEndedAt: z.number().nullable().default(null),
  members: z.array(processIdentity),
});
const storedJournal = z.object({
  version: z.literal(1),
  runtime: processIdentity,
  groups: z.array(storedGroup),
});
let journalPath: string | undefined;
let runtimeIdentity: ProcessIdentity | undefined;
let lastWritten = "";

// The real path of `path`, resolving its nearest existing ancestor when it does not exist yet.
function realPath(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(realPath(parent), basename(absolute));
  }
}

/**
 * Under a test run (`NODE_ENV=test`, inherited by every process a test starts)
 * the ownership directory must sit inside the temporary directory: a journal
 * written to a real home would be swept by the user's next start.
 */
export function assertDisposableJournalDirectory(directory: string): void {
  if (process.env.NODE_ENV !== "test") return;
  const scratch = realPath(tmpdir());
  const target = realPath(directory);
  const realHomeConfig = realPath(join(homedir(), ".otherside"));
  if (target === scratch || !`${target}${sep}`.startsWith(`${scratch}${sep}`)) {
    throw new Error(`Test process journals must live in a temporary directory, not ${directory}`);
  }
  if (`${target}${sep}`.startsWith(`${realHomeConfig}${sep}`)) {
    throw new Error(`Test process journals must never resolve to ${realHomeConfig}`);
  }
}

function establishRuntimeIdentity(): boolean {
  if (runtimeIdentity) return true;
  const row = readProcessRow(process.pid);
  if (!row) return false;
  assertDisposableJournalDirectory(journalDirectory());
  runtimeIdentity = { pid: row.pid, started: row.started };
  journalPath = join(journalDirectory(), `${randomUUID()}.json`);
  process.on("exit", removeEmptyOwnJournal);
  return true;
}

// A journal naming groups outlives the runtime so the next start can recover them.
function removeEmptyOwnJournal(): void {
  if (!journalPath || !lastWritten.endsWith('"groups":[]}')) return;
  try {
    unlinkSync(journalPath);
  } catch {}
}

/**
 * Writes this runtime's journal with no groups, so every other runtime's sweep
 * spares it and everything below it from the start, before it owns anything.
 */
export function announceProcessRuntime(): void {
  persistProcessGroups([]);
}

export function persistProcessGroups(groups: Iterable<OwnedProcessGroup>): void {
  if (!establishRuntimeIdentity() || !journalPath) return;
  const entries = [...groups].map((group) =>
    storedGroup.parse({ ...group, members: [...group.members.values()] }),
  );
  const content = JSON.stringify({ version: 1, runtime: runtimeIdentity, groups: entries });
  if (content === lastWritten) return;
  try {
    // Kept with no groups too: the journal is also what spares this runtime.
    mkdirSecure(dirname(journalPath), 0o700);
    atomicWriteFileSync(journalPath, content, 0o600);
    lastWritten = content;
  } catch (error) {
    reportProcessGroupWarning("[process-groups] Cannot persist process ownership:", error);
  }
}

export type StoredJournal = z.infer<typeof storedJournal>;

/** A journal another runtime wrote, read once and validated. */
export interface ReadJournal {
  path: string;
  journal: StoredJournal;
}

function journalDirectory(): string {
  return join(configRoot(), "process-groups");
}

// Parsed journals by path, reused while the file's size and mtime are unchanged.
const parsedJournals = new Map<string, { stamp: string; journal: StoredJournal }>();

/** Every valid journal in the ownership directory except this runtime's own. Silent on refusal. */
export function readJournals(): ReadJournal[] {
  let files: string[];
  try {
    files = readdirSync(journalDirectory());
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT")
      reportProcessGroupWarning("[process-groups] Cannot read recovery state:", error);
    return [];
  }
  const journals: ReadJournal[] = [];
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    const path = join(journalDirectory(), file);
    if (path === journalPath) continue;
    try {
      const info = lstatSync(path);
      if (
        !info.isFile() ||
        info.size > MAX_JOURNAL_BYTES ||
        (process.getuid && info.uid !== process.getuid())
      ) {
        reportProcessGroupWarning(`[process-groups] Skipping unverifiable journal ${file}.`);
        continue;
      }
      const stamp = `${info.size}:${info.mtimeMs}`;
      const cached = parsedJournals.get(path);
      if (cached?.stamp === stamp) {
        journals.push({ path, journal: cached.journal });
        continue;
      }
      const parsed = storedJournal.safeParse(JSON.parse(readFileSync(path, "utf8")));
      if (!parsed.success) {
        reportProcessGroupWarning(`[process-groups] Invalid recovery journal ${file}.`);
        continue;
      }
      parsedJournals.set(path, { stamp, journal: parsed.data });
      journals.push({ path, journal: parsed.data });
    } catch (error) {
      reportProcessGroupWarning(
        `[process-groups] Leaving unreadable journal ${file} alone:`,
        error,
      );
    }
  }
  return journals;
}

/**
 * Whether a journal's runtime has provably ended. A runtime whose pid still
 * answers but cannot be read counts as alive: its groups are never touched.
 */
export function runtimeHasEnded(runtime: ProcessIdentity, table: readonly ProcessRow[]): boolean {
  const current = table.find((row) => row.pid === runtime.pid);
  if (current) return !sameProcess(runtime, current);
  try {
    process.kill(runtime.pid, 0);
  } catch (error) {
    if (error instanceof Error && Reflect.get(error, "code") === "ESRCH") return true;
  }
  reportProcessGroupWarning(
    `[process-groups] Cannot establish that runtime ${runtime.pid} ended; preserving its groups.`,
  );
  return false;
}

export function removeJournal(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT")
      reportProcessGroupWarning("[process-groups] Cannot remove recovery journal:", error);
  }
}
