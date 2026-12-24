import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { WORKFLOW_SCRIPT_MAX_BYTES } from "@/engine/background/workflows/runtime/parser/types.ts";
import { sessionsRootForCwd } from "@/engine/session/paths.ts";
import { errorMessage, isErrno } from "@/kernel/std/errno.ts";

export interface WorkflowRunOrigin {
  cwd: string;
  sessionId: string;
  runId: string;
  journalPath: string;
}

export async function persistWorkflowRevision(runFolder: string, script: string): Promise<string> {
  const hash = createHash("sha256").update(script).digest("hex");
  const folder = join(runFolder, "sources");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${hash}.js`);
  try {
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(script);
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
  }
  if (
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex") !== hash
  )
    throw new Error("Workflow source revision checksum mismatch.");
  return hash;
}

export async function readWorkflowRevision(runFolder: string, hash: string): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error("Invalid workflow source revision.");
  const script = await readFile(join(runFolder, "sources", `${hash}.js`), "utf8");
  if (createHash("sha256").update(script).digest("hex") !== hash)
    throw new Error("Workflow source revision checksum mismatch.");
  return script;
}

export async function registerWorkflowRun(origin: WorkflowRunOrigin): Promise<void> {
  const folder = join(sessionsRootForCwd(origin.cwd), "workflow-runs");
  await mkdir(folder, { recursive: true, mode: 0o700 });
  const path = join(folder, `${origin.runId}.json`);
  try {
    const file = await open(path, "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(origin));
      await file.sync();
    } finally {
      await file.close();
    }
  } catch (error) {
    if (!isErrno(error, "EEXIST")) throw error;
    const existing = await resolveWorkflowRun(origin.cwd, origin.runId);
    if (existing?.journalPath !== origin.journalPath)
      throw new Error("Workflow run belongs to a different origin.");
  }
}

export async function resolveWorkflowRun(
  cwd: string,
  runId: string,
): Promise<WorkflowRunOrigin | null> {
  if (!/^wf_[a-z0-9-]{6,}$/.test(runId)) throw new Error("Invalid workflow run id.");
  const root = sessionsRootForCwd(cwd);
  try {
    const data: unknown = JSON.parse(
      await readFile(join(root, "workflow-runs", `${runId}.json`), "utf8"),
    );
    if (
      typeof data !== "object" ||
      data === null ||
      !("sessionId" in data) ||
      typeof data.sessionId !== "string" ||
      !data.sessionId ||
      /[\\/]/.test(data.sessionId) ||
      !("cwd" in data) ||
      data.cwd !== cwd ||
      !("journalPath" in data) ||
      data.journalPath !== join(workflowTranscriptDir(cwd, data.sessionId, runId), "journal.jsonl")
    )
      throw new Error("Invalid workflow run origin.");
    return { cwd, runId, sessionId: data.sessionId, journalPath: data.journalPath };
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
  }
  let sessions: string[];
  try {
    sessions = await readdir(root);
  } catch (error) {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  }
  const found: WorkflowRunOrigin[] = [];
  for (const sessionId of sessions) {
    const journalPath = join(workflowTranscriptDir(cwd, sessionId, runId), "journal.jsonl");
    for (const candidate of [journalPath, join(root, sessionId, "workflows", `${runId}.json`)]) {
      try {
        if ((await stat(candidate)).isFile()) {
          found.push({ cwd, runId, sessionId, journalPath });
          break;
        }
      } catch (error) {
        if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) throw error;
      }
    }
  }
  if (found.length > 1)
    throw new Error("Workflow run has multiple origins; refusing an ambiguous resume.");
  if (!found[0]) return null;
  await registerWorkflowRun(found[0]);
  return found[0];
}

export function getWorkflowRunDir(cwd: string, sessionId: string, runId: string): string {
  return join(sessionsRootForCwd(cwd), sessionId, "subagents", "workflows", runId);
}

export function workflowTranscriptDir(cwd: string, sessionId: string, runId: string): string {
  return getWorkflowRunDir(cwd, sessionId, runId);
}

export function getPersistedWorkflowScriptPath(
  cwd: string,
  sessionId: string,
  runId: string,
  workflowName: string,
): string {
  return join(
    sessionsRootForCwd(cwd),
    sessionId,
    "workflows",
    "scripts",
    `${slugifyWorkflowName(workflowName)}-${runId}.js`,
  );
}

export async function persistWorkflowProgram(input: {
  cwd: string;
  sessionId: string;
  runId: string;
  workflowName: string;
  script: string;
}): Promise<string> {
  const path = getPersistedWorkflowScriptPath(
    input.cwd,
    input.sessionId,
    input.runId,
    input.workflowName,
  );
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, input.script, "utf8");
  return path;
}

export async function loadWorkflowFromPath(
  cwd: string,
  path: string,
): Promise<{ ok: true; script: string; resolvedPath: string } | { ok: false; error: string }> {
  const resolvedPath = resolve(cwd, path);
  try {
    const script = await readFile(resolvedPath, "utf8");
    const byteLength = Buffer.byteLength(script, "utf8");
    if (byteLength > WORKFLOW_SCRIPT_MAX_BYTES) {
      return {
        ok: false,
        error: `Workflow script file ${resolvedPath} is ${byteLength} bytes; max ${WORKFLOW_SCRIPT_MAX_BYTES}`,
      };
    }
    return { ok: true, script, resolvedPath };
  } catch (error) {
    if (isErrno(error, "ENOENT")) {
      return { ok: false, error: `Workflow script file not found: ${resolvedPath}` };
    }
    return {
      ok: false,
      error: `Failed to read workflow script file ${resolvedPath}: ${errorMessage(error)}`,
    };
  }
}

export function slugifyWorkflowName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug : "workflow";
}
