import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";
import { syncDirectory } from "@/kernel/std/fs/secure-fs.ts";

const reservations = new Set<string>();
export function reserveWorkflowRun(runId: string): () => void {
  if (reservations.has(runId))
    throw new Error(`Workflow ${runId} already has an active launch or resume.`);
  reservations.add(runId);
  let released = false;
  return () => {
    if (!released) reservations.delete(runId);
    released = true;
  };
}
interface LeaseOwner {
  pid: number;
  owner: string;
}
async function durableFile(path: string, data: unknown): Promise<void> {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(JSON.stringify(data));
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function newestGeneration(root: string): Promise<number> {
  const entries = await readdir(root);
  return entries.reduce(
    (latest, name) => (/^\d+$/.test(name) ? Math.max(latest, Number(name)) : latest),
    0,
  );
}
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !isErrno(error, "ESRCH");
  }
}
async function readOwner(path: string): Promise<LeaseOwner> {
  const value: unknown = JSON.parse(await readFile(path, "utf8"));
  if (
    typeof value !== "object" ||
    value === null ||
    !("pid" in value) ||
    !("owner" in value) ||
    !Number.isSafeInteger(value.pid) ||
    typeof value.pid !== "number" ||
    value.pid <= 0 ||
    typeof value.owner !== "string"
  )
    throw new Error("Invalid workflow lease owner; recovery requires inspection.");
  return { pid: value.pid, owner: value.owner };
}
export async function workflowRunHasLiveLease(runFolder: string): Promise<boolean> {
  const root = join(runFolder, "leases");
  let generation: number;
  try {
    generation = await newestGeneration(root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return false;
    throw error;
  }
  if (!generation) return false;
  const folder = join(root, String(generation));
  try {
    await readFile(join(folder, "released"));
    return false;
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
  try {
    return processAlive((await readOwner(join(folder, "owner"))).pid);
  } catch {
    return true;
  }
}

export interface WorkflowRunLease {
  generation: number;
  owner: string;
  assertOwned: () => Promise<void>;
  release: () => Promise<void>;
}
export async function acquireWorkflowRunLease(runFolder: string): Promise<WorkflowRunLease> {
  const root = join(runFolder, "leases");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const previous = await newestGeneration(root);
  if (previous) {
    const folder = join(root, String(previous));
    try {
      await readFile(join(folder, "released"));
    } catch (error) {
      if (!isErrno(error, "ENOENT")) throw error;
      const owner = await readOwner(join(folder, "owner"));
      if (processAlive(owner.pid))
        throw new Error(
          `Workflow has a live lease owned by process ${owner.pid}; stop it before resuming.`,
        );
    }
  }
  const generation = previous + 1;
  const folder = join(root, String(generation));
  const owner = randomUUID();
  const pending = join(root, `.pending-${owner}`);
  await mkdir(pending, { mode: 0o700 });
  try {
    await durableFile(join(pending, "owner"), { pid: process.pid, owner });
    await rename(pending, folder);
    await syncDirectory(root);
  } catch (error) {
    await rm(pending, { recursive: true, force: true });
    if (isErrno(error, "EEXIST") || isErrno(error, "ENOTEMPTY"))
      throw new Error("Another workflow resume acquired the run lease.");
    throw error;
  }
  let released = false;
  const assertOwned = async (): Promise<void> => {
    if (
      released ||
      (await newestGeneration(root)) !== generation ||
      (await readOwner(join(folder, "owner"))).owner !== owner
    )
      throw new Error("Workflow lease was fenced by a newer generation.");
  };
  return {
    generation,
    owner,
    assertOwned,
    release: async () => {
      if (released) return;
      await assertOwned();
      await durableFile(join(folder, "released"), { owner });
      released = true;
    },
  };
}
