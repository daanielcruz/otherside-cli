import { readdir, rm } from "node:fs/promises";
import { release } from "node:os";
import { join, resolve } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";
import { installNativeHelper } from "@/kernel/std/fs/native-helper.ts";
import { nativeHelpersRoot } from "@/kernel/std/fs/paths.ts";
import { WindowRefusal } from "@/platform/computer-use/protocol.ts";

const MACOS_14_DARWIN_MAJOR = 23;
const HELPER_NAME = "computer-use";
const PROCESS_DIRECTORY = /^computer-use-process-(\d+)$/;

function processDirectory(pid: number): string {
  return `${HELPER_NAME}-process-${pid}`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, "ESRCH");
  }
}

/** Removes the copies of cli processes that have exited. */
async function sweep(root: string): Promise<void> {
  const entries = await readdir(root).catch(() => []);
  await Promise.all(
    entries.map(async (entry) => {
      const pid = Number(PROCESS_DIRECTORY.exec(entry)?.[1]);
      if (!pid || pid === process.pid || alive(pid)) return;
      await rm(join(root, entry), { recursive: true, force: true }).catch(() => {});
    }),
  );
}

export async function computerUseHelper(): Promise<string> {
  if (process.platform !== "darwin" || !(Number.parseInt(release(), 10) >= MACOS_14_DARWIN_MAJOR)) {
    throw new WindowRefusal("Computer Use requires macOS 14 or later.");
  }
  let bytes: Uint8Array;
  try {
    // Bun embeds this file when present. Non-Apple builds have no Swift artifact.
    const { default: path } = await import("./native/computer-use.bin", { with: { type: "file" } });
    bytes = await Bun.file(path).bytes();
    if (!bytes.length) throw new Error("Empty helper");
  } catch {
    throw new Error("The macOS Computer Use helper is not included in this build.");
  }
  const root = resolve(nativeHelpersRoot());
  await sweep(root);
  // Screen capture stalls in a second live process started from the same executable path once
  // the first has captured, so each cli process runs its own copy.
  return installNativeHelper(HELPER_NAME, bytes, join(root, processDirectory(process.pid)));
}
