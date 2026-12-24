import { spawn, spawnSync } from "node:child_process";
import { basename } from "node:path";

import { isWindows } from "../platform.ts";
import { PROCESS_TABLE_TIMEOUT_MS } from "./constants.ts";
import { darwinNativeProcessTable, type NativeProcessTable } from "./darwin-process-info.ts";
import { reportProcessGroupWarning } from "./report.ts";
import type { ProcessIdentity, ProcessRow } from "./types.ts";

const PS_COLUMNS = "pid=,ppid=,pgid=,lstart=,stat=,comm=";
const PS_ARGS = ["-axo", PS_COLUMNS];
const PS_BUFFER_BYTES = 8 * 1024 * 1024;
const ROW_PATTERN = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(\S+)\s+(.*)$/;
/** Terminal multiplexer servers: they outlive their client and spawn windows on request. */
const MULTIPLEXER_SERVERS = new Set(["tmux", "screen"]);

let unverifiableWarned = false;
let sandboxedSource: NativeProcessTable | null | undefined;

function psEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C", TZ: "UTC" };
}

/**
 * The in-process table when this runtime runs inside a macOS sandbox, which refuses
 * to start the setuid process lister; null where the lister runs. Decided once:
 * a process never leaves its sandbox.
 */
export function sandboxedProcessSource(): NativeProcessTable | null {
  if (sandboxedSource !== undefined) return sandboxedSource;
  sandboxedSource = null;
  if (process.platform !== "darwin") return sandboxedSource;
  const probe = spawnSync("ps", ["-o", "pid=", "-p", String(process.pid)], {
    timeout: PROCESS_TABLE_TIMEOUT_MS,
    stdio: "ignore",
  });
  const refused = (probe.error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
  if (refused) sandboxedSource = darwinNativeProcessTable();
  return sandboxedSource;
}

function unverifiable(cause: unknown): null {
  if (!unverifiableWarned) {
    unverifiableWarned = true;
    reportProcessGroupWarning(
      "[process-groups] Cannot verify the process table; leaving unverified processes alone.",
      cause,
    );
  }
  return null;
}

function parseProcessTable(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split("\n")) {
    const match = line.match(ROW_PATTERN);
    if (!match) continue;
    rows.push({
      pid: Number(match[1]),
      parent: Number(match[2]),
      group: Number(match[3]),
      started: match[4]!.replace(/\s+/g, " "),
      zombie: match[5]!.startsWith("Z"),
      stopped: match[5]!.startsWith("T"),
      name: basename(match[6]!.trim()).toLowerCase(),
    });
  }
  return rows;
}

/** One synchronous snapshot, for paths that cannot yield (exit). Windows has none. */
export function readProcessTable(): ProcessRow[] | null {
  if (isWindows()) return null;
  const sandboxed = sandboxedProcessSource();
  if (sandboxed) return sandboxed.readTable();
  const result = spawnSync("ps", PS_ARGS, {
    encoding: "utf8",
    timeout: PROCESS_TABLE_TIMEOUT_MS,
    maxBuffer: PS_BUFFER_BYTES,
    env: psEnvironment(),
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return unverifiable(result.error ?? result.status);
  return parseProcessTable(result.stdout);
}

/**
 * One process's row, read without listing every process, for the paths that
 * cannot yield but need a single identity (spawn handshake, runtime identity).
 * Undefined when no such process exists; null when it cannot be verified, which is
 * always so on Windows: the `ps` Git brings there knows only Git's own processes,
 * and its refusal of these options reads like an answer that nothing matched.
 */
export function readProcessRow(pid: number): ProcessRow | null | undefined {
  if (isWindows()) return null;
  const sandboxed = sandboxedProcessSource();
  if (sandboxed) return sandboxed.readRow(pid);
  const result = spawnSync("ps", ["-o", PS_COLUMNS, "-p", String(pid)], {
    encoding: "utf8",
    timeout: PROCESS_TABLE_TIMEOUT_MS,
    env: psEnvironment(),
    windowsHide: true,
  });
  if (result.error) return unverifiable(result.error);
  const row = parseProcessTable(result.stdout).find((entry) => entry.pid === pid);
  if (row) return row;
  // ps exits 1 with nothing printed when no process matches.
  return result.status === 1 && result.stdout.trim() === ""
    ? undefined
    : unverifiable(result.status);
}

/** The same snapshot without blocking the event loop, so timers keep firing. */
export function readProcessTableAsync(): Promise<ProcessRow[] | null> {
  if (isWindows()) return Promise.resolve(null);
  const sandboxed = sandboxedProcessSource();
  if (sandboxed) return Promise.resolve(sandboxed.readTable());
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (rows: ProcessRow[] | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(rows);
    };
    const child = spawn("ps", PS_ARGS, {
      env: psEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(unverifiable("ps timed out"));
    }, PROCESS_TABLE_TIMEOUT_MS * 2);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > PS_BUFFER_BYTES) child.kill("SIGKILL");
    });
    child.on("error", (error) => finish(unverifiable(error)));
    child.on("close", (status) =>
      finish(status === 0 ? parseProcessTable(output) : unverifiable(status)),
    );
  });
}

/**
 * A multiplexer server: a session leader whose executable is a terminal multiplexer.
 * On Linux tmux renames itself after its role, so its server is listed as `tmux: server`.
 */
export function isMultiplexerServer(row: ProcessRow): boolean {
  return row.pid === row.group && MULTIPLEXER_SERVERS.has(row.name.replace(/: server$/, ""));
}

/** `roots` and every live process below them, never descending into `barrier`. */
export function withDescendants(
  roots: Iterable<number>,
  table: readonly ProcessRow[],
  barrier?: number,
): Set<number> {
  const found = new Set([...roots].filter((pid) => pid !== barrier));
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const row of table) {
      if (row.zombie || row.pid === barrier || found.has(row.pid) || !found.has(row.parent))
        continue;
      found.add(row.pid);
      expanded = true;
    }
  }
  return found;
}

export function processGroupExists(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error) || Reflect.get(error, "code") !== "ESRCH";
  }
}

export function sameProcess(identity: ProcessIdentity, row: ProcessRow): boolean {
  return identity.pid === row.pid && identity.started === row.started && !row.zombie;
}

export function signalProcess(target: number, signal: NodeJS.Signals): void {
  if (Math.abs(target) <= 1 || target === process.pid) return;
  try {
    process.kill(target, signal);
  } catch (error) {
    if (!(error instanceof Error) || Reflect.get(error, "code") !== "ESRCH") {
      reportProcessGroupWarning(`[process-groups] Could not send ${signal} to ${target}:`, error);
    }
  }
}
