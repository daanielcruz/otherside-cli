import { readdir, readFile, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pruneOrphanWorktrees } from "@/engine/background/subagents/worktree.ts";
import { importedSessionMarks } from "@/engine/import/ledger.ts";
import { emptyExpiredCallTalk } from "@/engine/session/call-talk-expiry.ts";
import { isConversationless } from "@/engine/session/listing.ts";
import { LITE_READ_BYTES, readSessionLite } from "@/engine/session/lite.ts";
import { ephemeralSessionsRoot } from "@/engine/session/paths.ts";
import { isSessionAlive } from "@/engine/session/registry.ts";
import { loadConfig } from "@/kernel/config/config.ts";
import {
  configRoot,
  isEphemeralSlug,
  projectsRoot,
  sessionRegistryDir,
  shellSnapshotsDir,
} from "@/kernel/std/fs/paths.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const CLEANUP_SENTINEL = ".last-cleanup";
const CLEANUP_FRESHNESS_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Days kept when the user sets no `cleanupPeriodDays`. */
export const DEFAULT_CLEANUP_DAYS = 30;
const SCHEDULE_DELAY_MS = 5_000;
const EPHEMERAL_DIRS = ["shell-snapshots", "tasks", "file-history", "debug", "image-cache"];
const TOOL_RESULTS_DIRNAME = "tool-results";
const DEFAULT_TOOL_RESULTS_MAX_BYTES = 512 * 1024 * 1024;
const TOOL_RESULTS_FRESH_MS = DAY_MS;
const SNAPSHOT_PREFIX = "snapshot-";
const SNAPSHOT_SUFFIX = ".sh";
const SNAPSHOT_PID_PATTERN = /^snapshot-(?:zsh|bash)-(\d+)\.sh$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What the last sweep learned of each session file's call talk, so an unchanged file is not read again. */
const CALL_TALK_LEDGER = ".call-talk-expiry.json";
const SUBAGENTS_DIRNAME = "subagents";
const WORKFLOW_RUNS_DIRNAME = "workflows";
/** A subagent's files: its transcript `agent-<id>.jsonl` and sidecars such as `agent-<id>.spec.json`. */
const AGENT_FILE_PATTERN = /^(agent-[A-Za-z0-9][A-Za-z0-9_-]{0,127})\./;

let scheduled = false;

export function scheduleRetentionCleanup(): void {
  if (scheduled) return;
  scheduled = true;
  setTimeout(() => {
    void pruneShellSnapshotsOnStartup().catch(() => {});
    void pruneOrphanTaskDirsOnStartup().catch(() => {});
    void runRetentionCleanup().catch(() => {});
  }, SCHEDULE_DELAY_MS).unref();
}

export function isSessionArtifact(name: string): boolean {
  if (UUID_PATTERN.test(name)) return true;
  if (!name.endsWith(".jsonl")) return false;
  return UUID_PATTERN.test(name.slice(0, -".jsonl".length));
}

export function getSessionIdFromEntry(entry: string): string | null {
  if (UUID_PATTERN.test(entry)) return entry;
  if (entry.endsWith(".jsonl")) {
    const candidate = entry.slice(0, -".jsonl".length);
    if (UUID_PATTERN.test(candidate)) return candidate;
  }
  return null;
}

async function cleanupPeriodDays(): Promise<number | null> {
  try {
    const cfg = await loadConfig();
    const v = cfg.cleanupPeriodDays;
    if (v === 0) return null;
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return Math.floor(v);
  } catch {}
  return DEFAULT_CLEANUP_DAYS;
}

export async function runRetentionCleanup(now = Date.now()): Promise<void> {
  const root = configRoot();
  if (await isCleanupFresh(root, now)) return;
  const days = await cleanupPeriodDays();
  if (days === null) return;
  await claimCleanup(root);
  const cutoff = now - days * DAY_MS;
  // What is said or done beside a conversation expires with the period, however recently the
  // conversation itself was written: each call line from when it was said, each subagent's and
  // workflow run's transcript from its last write.
  await sweepSideTranscripts(cutoff);
  await sweepCallTalk({ cutoff, now });
  await sweepProjects(cutoff);
  await sweepEphemeralSessions({ expired: cutoff, conversationless: now - DAY_MS });
  for (const dir of EPHEMERAL_DIRS) {
    await sweepEphemeralDir(join(root, dir), cutoff);
  }
  await sweepToolResultsBudget(now);
  await pruneOrphanWorktrees({ cwd: process.cwd(), cutoff }).catch(() => {});
}

function toolResultsBudgetBytes(): number | null {
  const raw = process.env.OTHERSIDE_TOOL_RESULTS_MAX_BYTES;
  if (raw === undefined) return DEFAULT_TOOL_RESULTS_MAX_BYTES;
  const parsed = Number.parseInt(raw, 10);
  if (parsed === 0) return null;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TOOL_RESULTS_MAX_BYTES;
}

interface SpillEntry {
  path: string;
  size: number;
  mtimeMs: number;
}

async function collectSpillFiles(roots: string[]): Promise<SpillEntry[]> {
  const entries: SpillEntry[] = [];
  for (const root of roots) {
    for (const slug of await safeReaddir(root)) {
      if (slug.startsWith(".")) continue;
      const slugDir = join(root, slug);
      for (const session of await safeReaddir(slugDir)) {
        if (session.startsWith(".")) continue;
        if (isSessionAlive(session)) continue;
        const importedAt = importedSessionMarks().get(session)?.importedAt ?? 0;
        const dir = join(slugDir, session, TOOL_RESULTS_DIRNAME);
        for (const file of await safeReaddir(dir)) {
          const path = join(dir, file);
          try {
            const info = await stat(path);
            const mtimeMs = Math.max(info.mtimeMs, importedAt);
            if (info.isFile()) entries.push({ path, size: info.size, mtimeMs });
          } catch {}
        }
      }
    }
  }
  return entries;
}

function toolResultsTtlMs(): number {
  const raw = process.env.OTHERSIDE_TOOL_RESULTS_TTL_DAYS;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return parsed * DAY_MS;
    }
  }
  return 7 * DAY_MS;
}

export async function sweepToolResultsBudget(now: number): Promise<void> {
  const files = await collectSpillFiles([projectsRoot(), ephemeralSessionsRoot()]);
  const ttlMs = toolResultsTtlMs();
  const ttlCutoff = now - ttlMs;
  const remainingFiles: SpillEntry[] = [];
  for (const file of files) {
    if (file.mtimeMs < ttlCutoff) {
      try {
        await unlink(file.path);
      } catch {}
    } else {
      remainingFiles.push(file);
    }
  }
  const budget = toolResultsBudgetBytes();
  if (budget === null) return;
  let total = remainingFiles.reduce((sum, file) => sum + file.size, 0);
  if (total <= budget) return;
  const freshCutoff = now - TOOL_RESULTS_FRESH_MS;
  const evictable = remainingFiles
    .filter((file) => file.mtimeMs < freshCutoff)
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const file of evictable) {
    if (total <= budget) break;
    try {
      await unlink(file.path);
      total -= file.size;
    } catch {}
  }
}

async function isCleanupFresh(root: string, now: number): Promise<boolean> {
  try {
    const sentinel = await stat(join(root, CLEANUP_SENTINEL));
    return now - sentinel.mtimeMs < CLEANUP_FRESHNESS_MS;
  } catch {
    return false;
  }
}

async function claimCleanup(root: string): Promise<void> {
  try {
    await writeFile(join(root, CLEANUP_SENTINEL), new Date().toISOString());
  } catch {}
}

async function hasNonEmptyMemoryDir(slugDir: string): Promise<boolean> {
  try {
    const entries = await readdir(join(slugDir, "memory"));
    return entries.length > 0;
  } catch {
    return false;
  }
}

/**
 * Write times before which a session in the temporary store expires, and one with no
 * conversation turn does.
 */
interface SessionCutoffs {
  expired: number;
  conversationless: number;
}

async function sweepProjects(cutoff: number): Promise<void> {
  const root = projectsRoot();
  for (const slug of await safeReaddir(root)) {
    if (slug.startsWith(".")) continue;
    if (isEphemeralSlug(slug) && !(await hasNonEmptyMemoryDir(join(root, slug)))) {
      const slugDir = join(root, slug);
      const entries = await safeReaddir(slugDir);
      let hasLive = false;
      for (const entry of entries) {
        const sessionId = getSessionIdFromEntry(entry);
        if (sessionId && isSessionAlive(sessionId)) {
          hasLive = true;
          break;
        }
      }
      if (!hasLive) {
        await rm(slugDir, { recursive: true, force: true }).catch(() => {});
        continue;
      }
    }
    await sweepStoredProject(join(root, slug), cutoff);
  }
}

/**
 * A stored project keeps every conversation file for good: only the user removes one.
 * What expires is the folder beside it (agent logs, spilled tool output, queued notices),
 * once the conversation itself has not been written for the whole period.
 */
async function sweepStoredProject(slugDir: string, cutoff: number): Promise<void> {
  const imported = importedSessionMarks();
  for (const entry of await safeReaddir(slugDir)) {
    if (!UUID_PATTERN.test(entry) || isSessionAlive(entry)) continue;
    // An imported session keeps its source's dates; its age here starts at the import.
    const importedAt = imported.get(entry)?.importedAt ?? 0;
    const lastWritten = Math.max(importedAt, await writeTime(join(slugDir, `${entry}.jsonl`)));
    if (lastWritten >= cutoff) continue;
    await removeIfExpired(join(slugDir, entry), cutoff);
  }
  await rmdirIfEmpty(slugDir);
}

/**
 * Removes the subagent and workflow transcripts last written before `cutoff`, the start of the
 * user's `cleanupPeriodDays`, from every session no running process holds, in both stores. The
 * conversation file is never read or touched.
 */
async function sweepSideTranscripts(cutoff: number): Promise<void> {
  const imported = importedSessionMarks();
  for (const root of [projectsRoot(), ephemeralSessionsRoot()]) {
    for (const slug of await safeReaddir(root)) {
      if (slug.startsWith(".")) continue;
      for (const entry of await safeReaddir(join(root, slug))) {
        if (!UUID_PATTERN.test(entry) || isSessionAlive(entry)) continue;
        // An imported session keeps its source's dates; its age here starts at the import.
        if ((imported.get(entry)?.importedAt ?? 0) >= cutoff) continue;
        await sweepSubagentsDir(join(root, slug, entry, SUBAGENTS_DIRNAME), cutoff);
      }
    }
  }
}

async function sweepSubagentsDir(dir: string, cutoff: number): Promise<void> {
  const agents = new Map<string, string[]>();
  for (const name of await safeReaddir(dir)) {
    const agent = AGENT_FILE_PATTERN.exec(name)?.[1];
    if (agent === undefined) continue;
    agents.set(agent, [...(agents.get(agent) ?? []), join(dir, name)]);
  }
  // A subagent's transcript and its sidecars go together, once none was written since.
  for (const files of agents.values()) await removeAllIfExpired(files, cutoff);
  const runs = join(dir, WORKFLOW_RUNS_DIRNAME);
  for (const run of await safeReaddir(runs)) await removeAllIfExpired([join(runs, run)], cutoff);
  await rmdirIfEmpty(runs);
  await rmdirIfEmpty(dir);
}

/** Removes every target when the newest write anywhere in them is before `cutoff`. */
async function removeAllIfExpired(targets: readonly string[], cutoff: number): Promise<void> {
  for (const target of targets) {
    if ((await newestWriteTime(target)) >= cutoff) return;
  }
  for (const target of targets) await rm(target, { recursive: true, force: true }).catch(() => {});
}

/** The latest write time of a file, or of any file in a folder; 0 when there is none. */
async function newestWriteTime(target: string): Promise<number> {
  try {
    const info = await stat(target);
    if (!info.isDirectory()) return info.mtimeMs;
    let newest = 0;
    for (const name of await safeReaddir(target)) {
      newest = Math.max(newest, await newestWriteTime(join(target, name)));
    }
    return newest;
  } catch {
    return 0;
  }
}

/** A session file as the last call-talk sweep left it, and when its kept talk next expires. */
interface CallTalkLedgerEntry {
  size: number;
  mtimeMs: number;
  nextExpiry: number | null;
}

/**
 * Empties the words of call talk said before `cutoff`, the start of the user's
 * `cleanupPeriodDays`, in every stored session no running
 * process holds, and of the copies its model read. A file unchanged since a sweep found no
 * talk due is not read again until its oldest kept talk falls due.
 */
async function sweepCallTalk(times: { cutoff: number; now: number }): Promise<void> {
  const ledgerPath = join(configRoot(), CALL_TALK_LEDGER);
  const earlier = await readCallTalkLedger(ledgerPath);
  const ledger: Record<string, CallTalkLedgerEntry> = {};
  for (const root of [projectsRoot(), ephemeralSessionsRoot()]) {
    for (const slug of await safeReaddir(root)) {
      if (slug.startsWith(".")) continue;
      for (const entry of await safeReaddir(join(root, slug))) {
        const sessionId = getSessionIdFromEntry(entry);
        if (sessionId === null || !entry.endsWith(".jsonl") || isSessionAlive(sessionId)) continue;
        const path = join(root, slug, entry);
        const swept = await sweepSessionCallTalk(path, sessionId, earlier[path], times);
        if (swept !== null) ledger[path] = swept;
      }
    }
  }
  await writeFile(ledgerPath, JSON.stringify(ledger)).catch(() => {});
}

async function sweepSessionCallTalk(
  path: string,
  sessionId: string,
  known: CallTalkLedgerEntry | undefined,
  times: { cutoff: number; now: number },
): Promise<CallTalkLedgerEntry | null> {
  try {
    const before = await stat(path);
    const unchanged = known?.size === before.size && known.mtimeMs === before.mtimeMs;
    if (unchanged && (known.nextExpiry === null || known.nextExpiry >= times.cutoff)) return known;
    // The claim's folder only names where the sweep held the session for a moment.
    const swept = await emptyExpiredCallTalk({
      path,
      session: { id: sessionId, cwd: dirname(path) },
      cutoff: times.cutoff,
    });
    if (swept === null) return null;
    const after = await stat(path);
    return { size: after.size, mtimeMs: after.mtimeMs, nextExpiry: swept.nextExpiry };
  } catch {
    return null;
  }
}

async function readCallTalkLedger(path: string): Promise<Record<string, CallTalkLedgerEntry>> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
    if (!isRecord(parsed)) return {};
    const entries: Record<string, CallTalkLedgerEntry> = {};
    for (const [file, entry] of Object.entries(parsed)) {
      if (isCallTalkLedgerEntry(entry)) entries[file] = entry;
    }
    return entries;
  } catch {
    return {};
  }
}

function isCallTalkLedgerEntry(value: unknown): value is CallTalkLedgerEntry {
  return (
    isRecord(value) &&
    typeof value.size === "number" &&
    typeof value.mtimeMs === "number" &&
    (value.nextExpiry === null || typeof value.nextExpiry === "number")
  );
}

/** When a file was last written, or 0 when it is not there. */
async function writeTime(path: string): Promise<number> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return 0;
  }
}

async function sweepEphemeralSessions(cutoffs: SessionCutoffs): Promise<void> {
  const root = ephemeralSessionsRoot();
  for (const slug of await safeReaddir(root)) {
    if (slug.startsWith(".")) continue;
    await sweepTemporaryProject(join(root, slug), cutoffs);
  }
}

async function sweepTemporaryProject(slugDir: string, cutoffs: SessionCutoffs): Promise<void> {
  const imported = importedSessionMarks();
  for (const entry of await safeReaddir(slugDir)) {
    if (entry.startsWith(".")) continue;
    if (!isSessionArtifact(entry)) continue;
    const sessionId = getSessionIdFromEntry(entry);
    if (sessionId && isSessionAlive(sessionId)) continue;
    // An imported session keeps its source's dates; its age here starts at the import.
    const importedAt = sessionId === null ? undefined : imported.get(sessionId)?.importedAt;
    if (importedAt !== undefined && importedAt >= cutoffs.expired) continue;
    await removeIfExpired(join(slugDir, entry), cutoffs.expired);
    if (importedAt === undefined && entry.endsWith(".jsonl"))
      await removeIfConversationless(join(slugDir, entry), cutoffs.conversationless);
  }
  await rmdirIfEmpty(slugDir);
}

/** Removes a session file last written before `cutoff` that holds no title and no turn. */
async function removeIfConversationless(path: string, cutoff: number): Promise<void> {
  try {
    const info = await stat(path);
    if (info.mtimeMs >= cutoff) return;
    const window = await readSessionLite({
      path,
      sizeBytes: info.size,
      buffer: Buffer.alloc(LITE_READ_BYTES),
    });
    if (window !== null && isConversationless(window, info.size)) await unlink(path);
  } catch {}
}

async function rmdirIfEmpty(dir: string): Promise<void> {
  try {
    const remaining = await readdir(dir);
    if (remaining.length === 0) await rmdir(dir);
  } catch {}
}

async function sweepEphemeralDir(dir: string, cutoff: number): Promise<void> {
  for (const entry of await safeReaddir(dir)) {
    if (entry.startsWith(".")) continue;
    if (UUID_PATTERN.test(entry) && isSessionAlive(entry)) continue;
    await removeIfExpired(join(dir, entry), cutoff);
  }
}

async function removeIfExpired(target: string, cutoff: number): Promise<void> {
  try {
    const info = await stat(target);
    if (info.mtimeMs >= cutoff) return;
    await rm(target, { recursive: true, force: true });
  } catch {}
}

async function safeReaddir(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

function startOfTodayMs(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function pruneShellSnapshotsOnStartup(now = Date.now()): Promise<void> {
  if ((await cleanupPeriodDays()) === null) return;
  const dir = shellSnapshotsDir();
  const cutoff = startOfTodayMs(now);
  for (const entry of await safeReaddir(dir)) {
    if (!entry.startsWith(SNAPSHOT_PREFIX) || !entry.endsWith(SNAPSHOT_SUFFIX)) continue;
    const target = join(dir, entry);
    const pidMatch = entry.match(SNAPSHOT_PID_PATTERN);
    if (pidMatch !== null) {
      const pidRaw = pidMatch[1];
      const pid = pidRaw !== undefined ? Number.parseInt(pidRaw, 10) : Number.NaN;
      if (!Number.isNaN(pid) && pid !== process.pid && !isProcessAlive(pid)) {
        await unlink(target).catch(() => {});
      }
      continue;
    }
    try {
      const info = await stat(target);
      if (info.isFile() && info.mtimeMs < cutoff) await unlink(target);
    } catch {}
  }
}

export async function pruneOrphanTaskDirsOnStartup(): Promise<void> {
  await pruneOrphanTaskDirs(Date.now());
}

export async function pruneOrphanTaskDirs(now = Date.now(), customTmpDir?: string): Promise<void> {
  const baseTmp = customTmpDir ?? tmpdir();
  const candidates = await safeReaddir(baseTmp);
  const liveSessions = await getLiveSessionsFromRegistry();
  for (const entry of candidates) {
    if (!entry.startsWith("otherside-")) continue;
    const othersideDir = join(baseTmp, entry);
    await pruneDir(othersideDir, liveSessions, now);
  }
}

async function getLiveSessionsFromRegistry(): Promise<{ pid: number; sanitized: string }[]> {
  const dir = sessionRegistryDir();
  const entries: { pid: number; sanitized: string }[] = [];
  try {
    const files = await readdir(dir);
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const sessionId = file.slice(0, -".json".length);
      const path = join(dir, file);
      try {
        const raw = await readFile(path, "utf8");
        const parsed = JSON.parse(raw);
        if (typeof parsed.pid === "number") {
          if (isProcessAlive(parsed.pid)) {
            entries.push({
              pid: parsed.pid,
              sanitized: sessionId.replace(/[^A-Za-z0-9_-]/g, "_"),
            });
          }
        }
      } catch {}
    }
  } catch {}
  return entries;
}

async function pruneDir(
  dirPath: string,
  liveSessions: { pid: number; sanitized: string }[],
  now: number,
): Promise<boolean> {
  const segments = dirPath.split(/[/\\]/);
  for (const segment of segments) {
    if (segment.startsWith("pid-")) {
      const pidRaw = segment.slice("pid-".length);
      const pid = Number.parseInt(pidRaw, 10);
      if (!Number.isNaN(pid) && isProcessAlive(pid)) {
        return true;
      }
    }
    if (liveSessions.some((s) => s.sanitized === segment)) {
      return true;
    }
  }
  try {
    const stats = await stat(dirPath);
    if (now - stats.mtimeMs < 60 * 60 * 1000) {
      return true;
    }
  } catch {
    return true;
  }
  const entries = await safeReaddir(dirPath);
  let hasActiveChildren = false;
  for (const entry of entries) {
    const childPath = join(dirPath, entry);
    try {
      const childStats = await stat(childPath);
      if (childStats.isDirectory()) {
        const isActive = await pruneDir(childPath, liveSessions, now);
        if (isActive) {
          hasActiveChildren = true;
        }
      } else {
        if (now - childStats.mtimeMs < 60 * 60 * 1000) {
          hasActiveChildren = true;
        } else {
          await unlink(childPath).catch(() => {});
        }
      }
    } catch {
      hasActiveChildren = true;
    }
  }
  if (hasActiveChildren) {
    return true;
  }
  try {
    await rm(dirPath, { recursive: true, force: true });
    return false;
  } catch {
    return true;
  }
}
