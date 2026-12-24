import { randomUUID } from "node:crypto";
import { existsSync, type FSWatcher, unlinkSync, watch } from "node:fs";
import { basename, dirname, join } from "node:path";
import { configRoot } from "../../fs/paths.ts";
import { mkdirSecure } from "../../fs/secure-fs.ts";
import { isWindows } from "../platform.ts";
import {
  GROUP_GRACE_MS,
  GROUP_POLL_MS,
  SERVICE_GRACE_MS,
  SPAWN_HANDSHAKE_MS,
} from "./constants.ts";
import {
  announceProcessRuntime,
  assertDisposableJournalDirectory,
  persistProcessGroups,
  type ReadJournal,
  readJournals,
  removeJournal,
  runtimeHasEnded,
} from "./journal.ts";
import {
  leaderStartedAtMs,
  listedNowMs,
  markedWithinLeaderLife,
  markersReadable,
  readProcessMarkers,
} from "./marker.ts";
import { reportProcessGroupWarning } from "./report.ts";
import {
  isMultiplexerServer,
  processGroupExists,
  readProcessRow,
  readProcessTable,
  readProcessTableAsync,
  sameProcess,
  signalProcess,
  withDescendants,
} from "./table.ts";
import type {
  GroupOwnership,
  OwnedProcessGroup,
  ProcessIdentity,
  ProcessRow,
  ProcessSnapshot,
} from "./types.ts";
import { GROUP_KINDS } from "./types.ts";
import { endProcessTree, endProcessTreeSync } from "./windows-tree.ts";

export type { GroupOwnership, OwnedProcessGroup } from "./types.ts";

const runtimeSessionId = randomUUID();

const groups = new Map<number, OwnedProcessGroup>();
const stopping = new Map<OwnedProcessGroup, Promise<void>>();
const exitGateWatches = new Map<number, FSWatcher>();
let observer: ReturnType<typeof setInterval> | undefined;
let observing = false;
let exitHookReady = false;

const EMPTY_SNAPSHOT: ProcessSnapshot = { takenAt: 0, table: [], markers: null, spared: new Set() };

function earliestStart(
  entries: Iterable<Pick<OwnedProcessGroup, "startedAt" | "leaderStart">>,
): number {
  let earliest = Number.POSITIVE_INFINITY;
  for (const entry of entries) earliest = Math.min(earliest, leaderStartedAtMs(entry));
  return earliest;
}

/**
 * Live runtimes other journals name, with everything below them. This runtime
 * is a barrier: one that launched it never makes its own groups unstoppable.
 */
function liveRuntimes(journals: readonly ReadJournal[], table: readonly ProcessRow[]): Set<number> {
  const roots = journals
    .map(({ journal }) => journal.runtime)
    .filter((runtime) => table.some((row) => sameProcess(runtime, row)))
    .map((runtime) => runtime.pid);
  return withDescendants(roots, table, process.pid);
}

/**
 * One reading of the process table, markers and other live runtimes, shared by
 * every decision of a sweep. Never blocks the event loop. Null when the table
 * cannot be read, in which case nothing is signalled.
 */
async function takeSnapshot(
  owned: Iterable<Pick<OwnedProcessGroup, "startedAt" | "leaderStart" | "marker">>,
  journals: readonly ReadJournal[] = readJournals(),
): Promise<ProcessSnapshot | null> {
  const takenAt = Date.now();
  const table = await readProcessTableAsync();
  if (!table) return null;
  const marked = [...owned].filter((entry) => entry.marker);
  const markers = marked.length > 0 ? await readProcessMarkers(table, earliestStart(marked)) : null;
  return { takenAt, table, markers, spared: liveRuntimes(journals, table) };
}

/** The synchronous snapshot for paths that cannot yield (exit): table only. */
function takeSnapshotSync(): ProcessSnapshot | null {
  const takenAt = Date.now();
  const table = readProcessTable();
  return table
    ? { takenAt, table, markers: null, spared: liveRuntimes(readJournals(), table) }
    : null;
}

export { announceProcessRuntime };

let recovery: Promise<void> | undefined;

/** Stops what crashed runtimes left behind; runs once, and the shutdown sweep awaits it. */
export function recoverAbandonedProcessGroups(): Promise<void> {
  recovery ??= recoverOnce().catch((error: unknown) =>
    reportProcessGroupWarning("[process-groups] Recovery failed:", error),
  );
  return recovery;
}

async function recoverOnce(): Promise<void> {
  if (isWindows()) return;
  const journals = readJournals();
  if (journals.length === 0) return;
  const snapshot = await takeSnapshot(
    journals.flatMap(({ journal }) => journal.groups),
    journals,
  );
  if (!snapshot) return;
  await Promise.all(
    journals.map(async ({ path, journal }) => {
      if (!runtimeHasEnded(journal.runtime, snapshot.table)) return;
      const recovered: OwnedProcessGroup[] = [];
      for (const entry of journal.groups) {
        const group: OwnedProcessGroup = { ...entry, members: new Map() };
        const members = recoveredMembers(group, entry.members, snapshot);
        if (members.length === 0) {
          reportProcessGroupWarning(
            `[process-groups] No matching process identity for pgid ${entry.pgid}; no signal sent.`,
          );
          continue;
        }
        group.members = new Map(members.map((member) => [member.pid, member]));
        recovered.push(group);
      }
      await Promise.all(
        recovered.map(async (group) => {
          if (groups.has(group.pgid)) return;
          groups.set(group.pgid, group);
          ensureExitHook();
          await stopProcessGroup(group.pgid);
        }),
      );
      if (recovered.every((group) => !groups.has(group.pgid))) removeJournal(path);
    }),
  );
}

// A crashed runtime's group: its journaled identities, plus processes that carry
// its marker and started while its leader lived. A runtime alive under another
// journal, and everything it started, is never part of it.
function recoveredMembers(
  group: OwnedProcessGroup,
  journaled: readonly ProcessIdentity[],
  snapshot: ProcessSnapshot,
): ProcessIdentity[] {
  const members = journaled.filter(
    (member) =>
      !snapshot.spared.has(member.pid) && snapshot.table.some((row) => sameProcess(member, row)),
  );
  for (const pid of markedMembers(group, snapshot)) {
    if (members.some((member) => member.pid === pid)) continue;
    const row = snapshot.table.find((entry) => entry.pid === pid);
    if (row) members.push({ pid: row.pid, started: row.started });
  }
  return members;
}

export function listProcessGroups(): readonly OwnedProcessGroup[] {
  return [...groups.values()].map((group) => ({ ...group, members: new Map(group.members) }));
}

export function createProcessExitGate(): string | undefined {
  if (isWindows()) return undefined;
  const directory = join(configRoot(), "process-groups");
  assertDisposableJournalDirectory(directory);
  mkdirSecure(directory, 0o700);
  return join(directory, `.exit-${runtimeSessionId}-${randomUUID()}`);
}

export function registerProcessGroup(
  pgid: number,
  ownership: GroupOwnership & { exitGate?: string | undefined; marker?: string | undefined },
): () => void {
  if (!Number.isInteger(pgid) || pgid <= 1) throw new Error("Invalid shell process group");
  const group: OwnedProcessGroup = {
    pgid,
    ownerId: ownership.ownerId ?? null,
    sessionId: ownership.sessionId ?? runtimeSessionId,
    startedAt: Date.now(),
    command: ownership.command ?? "",
    kind: ownership.kind ?? "command",
    leaderStart: null,
    marker: ownership.marker ?? null,
    leaderEndedAt: null,
    members: new Map(),
    exitGate: ownership.exitGate,
  };
  if (!isWindows()) {
    // The spawn hands its child back synchronously, so the handshake cannot yield.
    // It reads only the leader's row, which keeps each poll to a couple of ms.
    const deadline = Date.now() + SPAWN_HANDSHAKE_MS;
    let leader: ProcessRow | undefined;
    do {
      leader = readProcessRow(pgid) ?? undefined;
      if (leader?.stopped) break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
    } while (Date.now() < deadline);
    if (!leader?.stopped) {
      signalProcess(pgid, "SIGKILL");
      throw new Error("Cannot establish shell ownership before execution");
    }
    group.leaderStart = leader.started;
    group.members.set(pgid, { pid: pgid, started: leader.started });
  }
  groups.set(pgid, group);
  if (!isWindows()) persistProcessGroups(groups.values());
  ensureExitHook();
  if (group.kind === "command") ensureGroupObservation();
  observeProcessExitGate(group);
  if (!isWindows()) signalProcess(pgid, "SIGCONT");
  return () => processGroupLeaderExited(group);
}

function ensureExitHook(): void {
  if (exitHookReady) return;
  exitHookReady = true;
  process.on("exit", forceStopProcessGroups);
}

function ensureGroupObservation(): void {
  if (observer) return;
  observer = setInterval(() => {
    if (observing) return;
    observing = true;
    void observeGroups().finally(() => {
      observing = false;
    });
  }, GROUP_POLL_MS);
  observer.unref();
}

async function observeGroups(): Promise<void> {
  if (isWindows()) return;
  const watched = [...groups.values()].filter((group) => group.kind === "command");
  if (watched.length === 0) {
    if (observer) clearInterval(observer);
    observer = undefined;
    return;
  }
  const snapshot = await takeSnapshot(watched);
  if (!snapshot) return;
  const current = watched.filter((group) => groups.get(group.pgid) === group);
  for (const group of collectAliveIn(current, snapshot)) {
    releaseProcessExitGate(group, snapshot.table);
  }
}

function hasVerifiedGroup(group: OwnedProcessGroup, table: readonly ProcessRow[]): boolean {
  const leader = table.find((row) => row.pid === group.pgid);
  const capturedGroupMember = table.some((row) => {
    const identity = group.members.get(row.pid);
    return row.group === group.pgid && !!identity && sameProcess(identity, row);
  });
  return capturedGroupMember && (!leader || leader.started === group.leaderStart);
}

/** Processes carrying the group's marker that started while its leader lived. */
function markedMembers(group: OwnedProcessGroup, snapshot: ProcessSnapshot): Set<number> {
  const marked = new Set<number>();
  const { marker } = group;
  if (!marker || !snapshot.markers) return marked;
  for (const row of snapshot.table) {
    if (row.zombie || row.pid === process.pid || snapshot.spared.has(row.pid)) continue;
    if (snapshot.markers.get(row.pid) === marker && markedWithinLeaderLife(row, group))
      marked.add(row.pid);
  }
  return marked;
}

// A multiplexer server spawns windows for whoever asks; once the leader that
// started it is gone, what it starts next belongs to the user, not to the group.
function claimsChildrenOf(group: OwnedProcessGroup, row: ProcessRow): boolean {
  return !isMultiplexerServer(row) || group.leaderEndedAt === null;
}

function collectGroup(group: OwnedProcessGroup, snapshot: ProcessSnapshot): boolean {
  const { table } = snapshot;
  const groupIdentityValid = hasVerifiedGroup(group, table);
  if (!groupIdentityValid && table.some((row) => row.group === group.pgid && !row.zombie)) {
    reportProcessGroupWarning(
      `[process-groups] Cannot prove ownership of pgid ${group.pgid}; preserving unverified members.`,
    );
  }
  const live = markedMembers(group, snapshot);
  for (const row of table) {
    if (row.zombie || snapshot.spared.has(row.pid)) continue;
    const captured = group.members.get(row.pid);
    if (
      (groupIdentityValid && row.group === group.pgid) ||
      (captured && sameProcess(captured, row))
    ) {
      live.add(row.pid);
    }
  }
  const rows = new Map(table.map((row) => [row.pid, row]));
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const row of table) {
      if (row.zombie || live.has(row.pid) || snapshot.spared.has(row.pid)) continue;
      const parent = rows.get(row.parent);
      if (!parent || !live.has(parent.pid) || !claimsChildrenOf(group, parent)) continue;
      const known = group.members.get(row.pid);
      if (isMultiplexerServer(parent) && !(known && sameProcess(known, row))) {
        if (!markedWithinLeaderLife(row, group)) continue;
      }
      live.add(row.pid);
      expanded = true;
    }
  }
  group.members.clear();
  for (const row of table) {
    if (live.has(row.pid)) group.members.set(row.pid, { pid: row.pid, started: row.started });
  }
  return live.size > 0;
}

function observeProcessExitGate(group: OwnedProcessGroup): void {
  const gate = group.exitGate;
  if (!gate) return;
  try {
    const watcher = watch(dirname(gate), (_event, filename) => {
      if (filename !== basename(gate) || groups.get(group.pgid) !== group || !existsSync(gate))
        return;
      void takeSnapshot([group]).then((snapshot) => {
        if (!snapshot || groups.get(group.pgid) !== group) return;
        collectGroup(group, snapshot);
        releaseProcessExitGate(group, snapshot.table);
      });
    });
    watcher.unref();
    watcher.on("error", (error) =>
      reportProcessGroupWarning(
        "[process-groups] Exit observation failed; using periodic verification:",
        error,
      ),
    );
    exitGateWatches.set(group.pgid, watcher);
  } catch (error) {
    reportProcessGroupWarning(
      "[process-groups] Cannot observe exit gate; using periodic verification:",
      error,
    );
  }
}

function discardProcessExitGate(group: OwnedProcessGroup): void {
  exitGateWatches.get(group.pgid)?.close();
  exitGateWatches.delete(group.pgid);
  if (!group.exitGate) return;
  try {
    unlinkSync(group.exitGate);
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ENOENT")
      reportProcessGroupWarning("[process-groups] Cannot remove exit gate:", error);
  }
  delete group.exitGate;
}

function releaseProcessExitGate(group: OwnedProcessGroup, table: readonly ProcessRow[]): void {
  if (!group.exitGate || !existsSync(group.exitGate)) return;
  const leader = table.find((row) => row.pid === group.pgid);
  if (!leader?.stopped || leader.started !== group.leaderStart) return;
  // Persist descendants while the leader still proves the group's identity.
  persistProcessGroups(groups.values());
  discardProcessExitGate(group);
  signalProcess(group.pgid, "SIGCONT");
}

function forgetProcessGroup(group: OwnedProcessGroup): void {
  if (groups.get(group.pgid) !== group) return;
  discardProcessExitGate(group);
  groups.delete(group.pgid);
}

function processGroupLeaderExited(group: OwnedProcessGroup): void {
  if (groups.get(group.pgid) !== group) return;
  group.leaderEndedAt = listedNowMs();
  discardProcessExitGate(group);
  if (isWindows()) groups.delete(group.pgid);
  // A group being stopped is settled by its stop; any other is re-read without blocking.
  else if (!stopping.has(group)) void settleWithoutLeader(group);
}

async function settleWithoutLeader(group: OwnedProcessGroup): Promise<void> {
  await collectAlive([group]);
  // A command's group is re-read by the observer; a server's has only this second reading.
  if (group.kind === "command" || group.members.size > 0) return;
  await Bun.sleep(GROUP_POLL_MS);
  if (groups.get(group.pgid) === group && !stopping.has(group)) await collectAlive([group]);
}

/** Liveness for a tool result, read without blocking: identity-tracked members only. */
export async function processGroupAlive(pgid: number): Promise<boolean> {
  const group = groups.get(pgid);
  if (!group) return false;
  if (isWindows()) return true;
  const groupExists = processGroupExists(pgid);
  const takenAt = Date.now();
  const table = await readProcessTableAsync();
  if (groups.get(pgid) !== group) return false;
  if (!table) return groupExists || group.members.size > 0;
  const alive = collectGroup(group, { takenAt, table, markers: null, spared: new Set() });
  if (!alive && !group.marker) forgetProcessGroup(group);
  persistProcessGroups(groups.values());
  return alive;
}

/** Re-reads every target from one snapshot and forgets the ones that are gone. */
async function collectAlive(targets: readonly OwnedProcessGroup[]): Promise<OwnedProcessGroup[]> {
  if (isWindows()) return [...targets];
  const snapshot = await takeSnapshot(targets);
  if (!snapshot) return [...targets];
  return collectAliveIn(targets, snapshot);
}

/**
 * Whether a reading that found nothing of a group settles that it ended. A process
 * detaching from it forks twice, and one reading can fall between the two, or be
 * overtaken by them while it runs; a reading of the markers that failed says nothing.
 */
function provenGone(group: OwnedProcessGroup, snapshot: ProcessSnapshot): boolean {
  if (!group.marker) return true;
  if (!snapshot.markers && markersReadable()) return false;
  if (group.emptySince !== undefined && snapshot.takenAt >= group.emptySince) return true;
  group.emptySince ??= Date.now();
  return false;
}

function collectAliveIn(
  targets: readonly OwnedProcessGroup[],
  snapshot: ProcessSnapshot,
): OwnedProcessGroup[] {
  const alive = targets.filter((group) => {
    if (collectGroup(group, snapshot)) {
      group.emptySince = undefined;
      return true;
    }
    if (!provenGone(group, snapshot)) return true;
    forgetProcessGroup(group);
    return false;
  });
  persistProcessGroups(groups.values());
  return alive;
}

function signalGroup(
  group: OwnedProcessGroup,
  signal: NodeJS.Signals,
  snapshot: ProcessSnapshot,
): void {
  if (isWindows()) {
    endProcessTreeSync(group.pgid);
    return;
  }
  const verifiedGroup = hasVerifiedGroup(group, snapshot.table);
  collectGroup(group, snapshot);
  // A live runtime that another journal names may sit inside this group (a session
  // the command launched with nohup): then only proven members are signalled.
  const hostsSpared = snapshot.table.some(
    (row) => row.group === group.pgid && snapshot.spared.has(row.pid),
  );
  if (
    verifiedGroup &&
    !hostsSpared &&
    snapshot.table.some((row) => row.group === group.pgid && group.members.has(row.pid))
  ) {
    signalProcess(-group.pgid, signal);
  }
  const hosts = hostingMultiplexers(group, snapshot.table);
  for (const member of group.members.values()) {
    if (!hosts.has(member.pid)) signalProcess(member.pid, signal);
  }
}

// A group whose live members are all multiplexers left running for the user's
// windows has nothing more to stop, so the sweep stops waiting on it.
function onlyHostsLeft(group: OwnedProcessGroup, table: readonly ProcessRow[]): boolean {
  const hosts = hostingMultiplexers(group, table);
  return hosts.size > 0 && [...group.members.keys()].every((pid) => hosts.has(pid));
}

// Stopping a multiplexer server takes every window down with it. One that also
// hosts a window outside the group (the user's) is left running; its windows
// that are ours are still stopped one by one.
function hostingMultiplexers(group: OwnedProcessGroup, table: readonly ProcessRow[]): Set<number> {
  const hosts = new Set<number>();
  for (const row of table) {
    if (!group.members.has(row.pid) || !isMultiplexerServer(row)) continue;
    if (
      table.some(
        (child) => child.parent === row.pid && !child.zombie && !group.members.has(child.pid),
      )
    )
      hosts.add(row.pid);
  }
  return hosts;
}

export function stopProcessGroup(pgid: number): Promise<void> {
  const group = groups.get(pgid);
  if (!group) return Promise.resolve();
  return stopGroups([group]);
}

/**
 * Stops groups together: one snapshot per round signals every group that has the
 * same time to end, so a sweep costs a few non-blocking reads however many it stops.
 */
function stopGroups(targets: readonly OwnedProcessGroup[]): Promise<void> {
  const pending = targets.map((group) => stopping.get(group)).filter((stop) => stop !== undefined);
  const idle = targets.filter((group) => !stopping.has(group));
  for (const kind of GROUP_KINDS) {
    const fresh = idle.filter((group) => group.kind === kind);
    if (fresh.length === 0) continue;
    const graceMs = kind === "service" ? SERVICE_GRACE_MS : GROUP_GRACE_MS;
    const stop = stopTogether(fresh, graceMs).finally(() => {
      for (const group of fresh) stopping.delete(group);
    });
    for (const group of fresh) stopping.set(group, stop);
    pending.push(stop);
  }
  return Promise.all(pending).then(() => undefined);
}

/** A busy machine can be too slow to list its processes once; giving up then would leave them running. */
async function snapshotWithin(
  owned: () => readonly OwnedProcessGroup[],
  deadline: number,
): Promise<ProcessSnapshot | null> {
  let snapshot = await takeSnapshot(owned());
  while (!snapshot && Date.now() < deadline) {
    await Bun.sleep(GROUP_POLL_MS);
    snapshot = await takeSnapshot(owned());
  }
  return snapshot;
}

async function stopTogether(targets: readonly OwnedProcessGroup[], graceMs: number): Promise<void> {
  const current = (): OwnedProcessGroup[] =>
    targets.filter((group) => groups.get(group.pgid) === group);
  const deadline = Date.now() + graceMs;
  const first = isWindows() ? EMPTY_SNAPSHOT : await snapshotWithin(current, deadline);
  if (!first) return;
  if (isWindows()) await Promise.all(current().map((group) => endProcessTree(group.pgid)));
  const asked = new Set<OwnedProcessGroup>();
  const askToStop = (group: OwnedProcessGroup, snapshot: ProcessSnapshot): void => {
    signalGroup(group, "SIGTERM", snapshot);
    if (group.members.size === 0) return;
    asked.add(group);
    // Everything the reading found was told to end, so the next one that finds nothing settles it.
    group.emptySince = Date.now();
  };
  if (!isWindows()) for (const group of current()) askToStop(group, first);
  persistProcessGroups(groups.values());
  while (Date.now() < deadline) {
    await Bun.sleep(Math.min(GROUP_POLL_MS, Math.max(1, deadline - Date.now())));
    const remaining = current();
    if (remaining.length === 0) return;
    const snapshot = isWindows() ? null : await takeSnapshot(remaining);
    if (!snapshot) continue;
    const alive = collectAliveIn(remaining, snapshot);
    for (const group of alive) {
      if (!asked.has(group) && group.members.size > 0) askToStop(group, snapshot);
    }
    if (alive.every((group) => onlyHostsLeft(group, snapshot.table))) return;
  }
  const remaining = current();
  if (remaining.length === 0) return;
  const last = isWindows() ? EMPTY_SNAPSHOT : await takeSnapshot(remaining);
  if (!last) return;
  for (const group of remaining) signalGroup(group, "SIGKILL", last);
  persistProcessGroups(groups.values());
  // Reaping may lag signal delivery; retain the entry until absence is verified.
  await Bun.sleep(GROUP_POLL_MS);
  await collectAlive(current());
}

export function stopGroupsForOwner(ownerId: string): number {
  const owned = [...groups.values()].filter((group) => group.ownerId === ownerId);
  void stopGroups(owned);
  return owned.length;
}

/** Moves a command's processes to another conversation: the main one when `ownerId` is undefined. */
export function setProcessGroupOwner(pgid: number, ownerId: string | undefined): void {
  const group = groups.get(pgid);
  if (group === undefined) return;
  group.ownerId = ownerId ?? null;
  persistProcessGroups(groups.values());
}

export async function waitForOwnerProcessGroups(ownerId: string): Promise<void> {
  await stopGroups([...groups.values()].filter((group) => group.ownerId === ownerId));
}

export async function stopConversationProcessGroups(
  sessionId: string,
  visibleGroups: ReadonlySet<number>,
): Promise<void> {
  await stopGroups(
    [...groups.values()].filter(
      (group) =>
        group.ownerId === null && group.sessionId === sessionId && !visibleGroups.has(group.pgid),
    ),
  );
}

export async function stopSessionProcessGroups(sessionId: string): Promise<void> {
  await stopGroups([...groups.values()].filter((group) => group.sessionId === sessionId));
}

export async function stopAllProcessGroups(): Promise<void> {
  await recovery;
  await stopGroups([...groups.values()]);
}

export function forceStopProcessGroups(): void {
  if (groups.size === 0) return;
  const snapshot = isWindows() ? EMPTY_SNAPSHOT : takeSnapshotSync();
  if (!snapshot) return;
  for (const group of groups.values()) signalGroup(group, "SIGKILL", snapshot);
}
