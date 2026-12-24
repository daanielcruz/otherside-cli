import { dlopen, FFIType, ptr } from "bun:ffi";

import type { ProcessRow } from "./types.ts";

// The process table read in-process through the system library, for a runtime
// inside a sandbox, where the setuid process lister cannot start. It sees only
// processes of the same user, which inside a sandbox is every process the runtime
// can start: no setuid program runs there either. Layout is the system's
// `struct proc_bsdinfo`.
const SYSTEM_LIBRARY = "/usr/lib/libSystem.B.dylib";
const MAX_PROCESSES = 16_384;
const BSD_INFO_FLAVOR = 3;
const BSD_INFO_BYTES = 136;
const STATUS_OFFSET = 4;
const PID_OFFSET = 12;
const PARENT_OFFSET = 16;
const NAME_OFFSET = 64;
const NAME_BYTES = 32;
const GROUP_OFFSET = 100;
const START_SECONDS_OFFSET = 120;
const STOPPED_STATUS = 4;
const ZOMBIE_STATUS = 5;
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

interface SystemProcessCalls {
  bsdInfo(pid: number, buffer: Uint8Array): number;
  listPids(buffer: Int32Array): number;
}

export interface NativeProcessTable {
  /** Undefined when no such process exists; null when it exists but cannot be read. */
  readRow(pid: number): ProcessRow | null | undefined;
  readTable(): ProcessRow[];
}

let nativeTable: NativeProcessTable | null | undefined;

function loadSystemProcessCalls(): SystemProcessCalls | null {
  try {
    const { symbols } = dlopen(SYSTEM_LIBRARY, {
      proc_pidinfo: {
        args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32],
        returns: FFIType.i32,
      },
      proc_listallpids: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    });
    return {
      bsdInfo: (pid, buffer) =>
        symbols.proc_pidinfo(pid, BSD_INFO_FLAVOR, 0n, ptr(buffer), buffer.length),
      listPids: (buffer) => symbols.proc_listallpids(ptr(buffer), buffer.byteLength),
    };
  } catch {
    return null;
  }
}

/** A start time in the process lister's `lstart` form (UTC, C locale), so identities from both sources compare equal. */
function listerStartTime(seconds: number): string {
  const date = new Date(seconds * 1000);
  const clock = [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return `${WEEKDAYS[date.getUTCDay()]} ${MONTHS[date.getUTCMonth()]} ${date.getUTCDate()} ${clock} ${date.getUTCFullYear()}`;
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error) || Reflect.get(error, "code") !== "ESRCH";
  }
}

function readBsdRow(calls: SystemProcessCalls, pid: number): ProcessRow | null | undefined {
  const buffer = new Uint8Array(BSD_INFO_BYTES);
  if (calls.bsdInfo(pid, buffer) !== BSD_INFO_BYTES) return processExists(pid) ? null : undefined;
  const view = new DataView(buffer.buffer);
  const status = view.getUint32(STATUS_OFFSET, true);
  const name = new TextDecoder()
    .decode(buffer.subarray(NAME_OFFSET, NAME_OFFSET + NAME_BYTES))
    .replace(/\0[\s\S]*$/, "");
  return {
    pid: view.getUint32(PID_OFFSET, true),
    parent: view.getUint32(PARENT_OFFSET, true),
    group: view.getUint32(GROUP_OFFSET, true),
    started: listerStartTime(Number(view.getBigUint64(START_SECONDS_OFFSET, true))),
    zombie: status === ZOMBIE_STATUS,
    stopped: status === STOPPED_STATUS,
    name: name.toLowerCase(),
  };
}

function readBsdTable(calls: SystemProcessCalls): ProcessRow[] {
  const pids = new Int32Array(MAX_PROCESSES);
  const count = Math.max(0, calls.listPids(pids));
  return [...pids.subarray(0, count)].flatMap((pid) => readBsdRow(calls, pid) ?? []);
}

/** The in-process process table, or null when the system library cannot be loaded. */
export function darwinNativeProcessTable(): NativeProcessTable | null {
  if (nativeTable !== undefined) return nativeTable;
  const calls = loadSystemProcessCalls();
  nativeTable = calls
    ? { readRow: (pid) => readBsdRow(calls, pid), readTable: () => readBsdTable(calls) }
    : null;
  return nativeTable;
}
