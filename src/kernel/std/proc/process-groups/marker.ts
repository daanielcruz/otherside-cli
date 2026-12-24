import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

import { GROUP_MARKER_ENV, PROCESS_TABLE_TIMEOUT_MS } from "./constants.ts";
import { sandboxedProcessSource } from "./table.ts";
import type { OwnedProcessGroup, ProcessIdentity, ProcessRow } from "./types.ts";

const MARKER_PATTERN = new RegExp(`(?:^|\\s)${GROUP_MARKER_ENV}=(\\S+)`);
const INIT_PID = 1;
const DETACH_WINDOW_MS = 1_000;
const MARKER_SCAN_BUFFER_BYTES = 64 * 1024 * 1024;

/**
 * The marker each process started since `sinceMs` carries in its environment.
 * A process that left its group (double fork, setsid, nohup) still carries what
 * it inherited, so this is how it remains provably ours. Linux reads
 * `/proc/<pid>/environ`; macOS reads `ps -E`, which shows the environment of
 * ordinary executables but not of system-protected ones, and cannot start inside
 * a sandbox. Null when the environment cannot be read at all. Never blocks the
 * event loop.
 */
export async function readProcessMarkers(
  table: readonly ProcessRow[],
  sinceMs: number,
): Promise<Map<number, string> | null> {
  const candidates = table.filter(
    (row) => !row.zombie && row.pid !== process.pid && startedSince(row, sinceMs),
  );
  if (candidates.length === 0) return new Map();
  if (!markersReadable()) return null;
  return process.platform === "linux"
    ? readLinuxMarkers(candidates)
    : readDarwinMarkers(candidates);
}

/** Whether this system shows other processes' environments at all; where it does, a null reading only failed. */
export function markersReadable(): boolean {
  if (process.platform === "linux") return true;
  return process.platform === "darwin" && !sandboxedProcessSource();
}

async function readLinuxMarkers(candidates: readonly ProcessRow[]): Promise<Map<number, string>> {
  const markers = new Map<number, string>();
  const prefix = `${GROUP_MARKER_ENV}=`;
  await Promise.all(
    candidates.map(async (row) => {
      let environment: string;
      try {
        environment = await readFile(`/proc/${row.pid}/environ`, "utf8");
      } catch {
        return;
      }
      const variable = environment.split("\0").find((entry) => entry.startsWith(prefix));
      if (variable) markers.set(row.pid, variable.slice(prefix.length));
    }),
  );
  return markers;
}

function readDarwinMarkers(candidates: readonly ProcessRow[]): Promise<Map<number, string> | null> {
  const pids = candidates.map((row) => row.pid).join(",");
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (markers: Map<number, string> | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(markers);
    };
    const child = spawn("ps", ["-Eww", "-o", "pid=,command=", "-p", pids], {
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, PROCESS_TABLE_TIMEOUT_MS * 4);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MARKER_SCAN_BUFFER_BYTES) child.kill("SIGKILL");
    });
    child.on("error", () => finish(null));
    // `ps -p` exits 1 when none of the candidates still exists, which is an answer.
    child.on("close", (status) => {
      if (status !== 0 && output.trim().length > 0) return finish(null);
      finish(parseDarwinMarkers(output));
    });
  });
}

function parseDarwinMarkers(output: string): Map<number, string> {
  const markers = new Map<number, string>();
  for (const line of output.split("\n")) {
    if (!line.includes(GROUP_MARKER_ENV)) continue;
    const pid = Number(line.match(/^\s*(\d+)/)?.[1]);
    const value = line.match(MARKER_PATTERN)?.[1];
    if (pid > 1 && value) markers.set(pid, value);
  }
  return markers;
}

/** When a process started, from its `ps` row (second precision). */
export function startedAtMs(row: Pick<ProcessIdentity, "started">): number {
  return Date.parse(`${row.started} UTC`);
}

/**
 * When a group's leader started, on the clock `ps` dates every process with. On
 * Linux that clock runs up to a second or so behind the system's, so a process is
 * compared with its leader's own row, never with the time the group was registered.
 */
export function leaderStartedAtMs(
  group: Pick<OwnedProcessGroup, "startedAt" | "leaderStart">,
): number {
  const listed =
    group.leaderStart === null ? Number.NaN : startedAtMs({ started: group.leaderStart });
  return Number.isFinite(listed) ? listed : group.startedAt;
}

/** Keeps a small error in reading the two clocks on the side of owning a process, not of losing it. */
const CLOCK_READING_MARGIN_MS = 50;

/**
 * The current time on the clock `ps` dates processes with. On Linux that clock counts
 * from the boot time cut to a whole second, so it runs behind by the part cut off.
 */
export function listedNowMs(now = Date.now()): number {
  if (process.platform !== "linux") return now;
  try {
    const bootSecond = Number(readFileSync("/proc/stat", "utf8").match(/^btime (\d+)$/m)?.[1]);
    const upMs = Number(readFileSync("/proc/uptime", "utf8").split(" ")[0]) * 1_000;
    const behind = now - upMs - bootSecond * 1_000 - CLOCK_READING_MARGIN_MS;
    return behind > 0 && behind < 1_000 ? now - behind : now;
  } catch {
    return now;
  }
}

/** Whether a process started no earlier than `sinceMs` (second precision). */
export function startedSince(row: ProcessRow, sinceMs: number): boolean {
  const started = startedAtMs(row);
  return Number.isFinite(started) && started >= Math.floor(sinceMs / 1_000) * 1_000;
}

/**
 * Whether a process carrying a group's marker belongs to it: it started while the
 * group's leader was alive. Anything started later inherited the marker from a
 * long-lived process (a terminal multiplexer, a daemon) on someone else's behalf.
 */
export function markedWithinLeaderLife(
  row: ProcessRow,
  group: Pick<OwnedProcessGroup, "startedAt" | "leaderStart" | "leaderEndedAt">,
  now = Date.now(),
): boolean {
  const started = startedAtMs(row);
  if (!Number.isFinite(started)) return false;
  // Start times have second precision: anything forked before the leader exited
  // started no later than the second it exited in.
  // One forked by a parent that is itself gone was still detaching as the leader left.
  const detachingMs = row.parent === INIT_PID ? DETACH_WINDOW_MS : 0;
  const leaderEnd = (group.leaderEndedAt ?? now) + detachingMs;
  return (
    startedSince(row, leaderStartedAtMs(group)) && started <= Math.floor(leaderEnd / 1_000) * 1_000
  );
}
