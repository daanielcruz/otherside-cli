import { dirname, join, sep } from "node:path";
import { systemPolicyDir } from "@/kernel/permissions/persist.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { readCliWorkingDirectories } from "@/kernel/std/fs/working-directories.ts";
import { isEnvTruthy } from "@/kernel/std/proc/env.ts";
import { autoMemEntrypoint, trimEntrypointContent } from "@/kernel/storage/memory/entrypoint.ts";
import { areExternalImportsAllowed } from "@/kernel/storage/memory/external-imports.ts";
import {
  FALLBACK_INSTRUCTION_FILES,
  GLOBAL_INSTRUCTION_FILES,
  instructionFileIn,
  LOCAL_INSTRUCTION_FILES,
  PROJECT_INSTRUCTION_FILES,
  PROJECT_RULES_DIR,
  USER_RULES_DIR,
} from "@/kernel/storage/memory/instruction-files.ts";
import { loadMatchingRules, loadUnconditionalRules } from "@/kernel/storage/memory/rules.ts";
import { isSessionMemoryEnabled } from "@/kernel/storage/memory/session-toggle.ts";
import {
  forkLoadPass,
  type LoadPass,
  loadInstructionTree,
  newLoadPass,
} from "@/kernel/storage/memory/tree.ts";
import type { MemoryFile, MemoryScope } from "@/kernel/storage/memory/types.ts";
import { canonicalize, readFileSafe, walkAncestors } from "@/kernel/storage/memory/walker.ts";

function autoMemFile(cwd: string, pass: LoadPass): MemoryFile | null {
  if (!isSessionMemoryEnabled()) return null;
  const entrypoint = autoMemEntrypoint(cwd);
  if (pass.processed.has(entrypoint)) return null;
  const raw = readFileSafe(entrypoint);
  if (raw === null || raw.trim().length === 0) return null;
  pass.processed.add(entrypoint);
  return { path: entrypoint, content: trimEntrypointContent(raw), scope: "automem" };
}

/**
 * Linked-worktree ancestry boundary: with cwd inside a linked worktree that
 * lives under its owner repository root, ancestor directories inside the
 * owner repo but outside the worktree belong to the MAIN checkout, so their
 * checked-in instruction files and rules are skipped. Private local files
 * only exist in the main checkout and still load; ancestors above the owner
 * repo load as usual.
 */
function worktreeAncestryExclusion(cwd: string): { ownerRoot: string; treeRoot: string } | null {
  const run = (args: string[]): string | null => {
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const value = result.stdout.toString().trim();
    return result.exitCode === 0 && value.length > 0 ? value : null;
  };
  const toplevel = run(["rev-parse", "--show-toplevel"]);
  const commonDir = run(["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (toplevel === null || commonDir === null) return null;
  const ownerRoot = canonicalize(dirname(commonDir));
  const treeRoot = canonicalize(toplevel);
  if (ownerRoot === treeRoot) return null;
  if (!`${treeRoot}${sep}`.startsWith(`${ownerRoot}${sep}`)) return null;
  return { ownerRoot, treeRoot };
}

function insideExclusionBand(
  dir: string,
  exclusion: { ownerRoot: string; treeRoot: string } | null,
): boolean {
  if (exclusion === null) return false;
  const canonical = canonicalize(dir);
  const inOwner =
    canonical === exclusion.ownerRoot ||
    `${canonical}${sep}`.startsWith(`${exclusion.ownerRoot}${sep}`);
  const inTree =
    canonical === exclusion.treeRoot ||
    `${canonical}${sep}`.startsWith(`${exclusion.treeRoot}${sep}`);
  return inOwner && !inTree;
}

interface SlotRequest {
  dir: string;
  names: readonly string[];
  scope: MemoryScope;
  pass: LoadPass;
  allowExternal: boolean;
}

/**
 * The directory's one instruction file among `names`, with its imports. A
 * file this pass already took under another scope (the user config root is
 * also the home directory's `.otherside/`), or one a setting excludes, leaves
 * the slot to the next name.
 */
export function loadInstructionSlot(request: SlotRequest): MemoryFile[] {
  const { processed, isExcluded } = request.pass;
  const path = instructionFileIn(
    request.dir,
    request.names,
    (candidate) =>
      !processed.has(candidate) &&
      !processed.has(canonicalize(candidate)) &&
      !isExcluded(candidate, request.scope),
  );
  if (path === null) return [];
  return loadInstructionTree({ ...request, path });
}

/** Rules dir of a project directory (or the managed policy root). */
export function projectRulesDir(dir: string): string {
  return join(dir, ...PROJECT_RULES_DIR);
}

export function userRulesDir(): string {
  return join(configRoot(), USER_RULES_DIR);
}

function managedFiles(pass: LoadPass): MemoryFile[] {
  const dir = systemPolicyDir();
  const request = { scope: "managed" as const, pass, allowExternal: pass.externalImportsAllowed };
  return [
    ...loadInstructionSlot({ ...request, dir, names: GLOBAL_INSTRUCTION_FILES }),
    ...loadUnconditionalRules({ ...request, dir: projectRulesDir(dir) }),
  ];
}

function userFiles(pass: LoadPass): MemoryFile[] {
  const request = { scope: "user" as const, pass, allowExternal: true };
  return [
    ...loadInstructionSlot({ ...request, dir: configRoot(), names: GLOBAL_INSTRUCTION_FILES }),
    ...loadUnconditionalRules({ ...request, dir: userRulesDir() }),
  ];
}

/** One directory's own files, kept apart until the walk decides their order. */
export interface DirectoryFiles {
  instructions: MemoryFile[];
  rules: MemoryFile[];
  local: MemoryFile[];
}

/** Whether a directory holds a checked-in or private instruction file that loaded. */
export function hasOwnInstructions(files: DirectoryFiles): boolean {
  return files.instructions.length > 0 || files.local.length > 0;
}

/**
 * One directory's own files: its checked-in instruction file, rules and
 * private local file. With `targetPath` (a file read below the session's
 * start), the directory's conditional rules whose globs match the target
 * follow its unconditional ones.
 */
export function loadDirectoryFiles(
  dir: string,
  pass: LoadPass,
  options: { includeCheckedIn: boolean; targetPath?: string },
): DirectoryFiles {
  const checkedIn = {
    scope: "project" as const,
    pass,
    allowExternal: pass.externalImportsAllowed,
  };
  return {
    instructions: options.includeCheckedIn
      ? loadInstructionSlot({ ...checkedIn, dir, names: PROJECT_INSTRUCTION_FILES })
      : [],
    local: loadInstructionSlot({
      dir,
      names: LOCAL_INSTRUCTION_FILES,
      scope: "local",
      pass,
      allowExternal: pass.externalImportsAllowed,
    }),
    rules: options.includeCheckedIn ? directoryRules(dir, checkedIn, options.targetPath) : [],
  };
}

/** Fills a directory's empty instruction slot from the fallback locations. */
export function loadFallbackInstructions(dir: string, files: DirectoryFiles, pass: LoadPass): void {
  files.instructions = loadInstructionSlot({
    dir,
    names: FALLBACK_INSTRUCTION_FILES,
    scope: "project",
    pass,
    allowExternal: pass.externalImportsAllowed,
  });
}

function directoryRules(
  dir: string,
  request: { scope: "project"; pass: LoadPass; allowExternal: boolean },
  targetPath: string | undefined,
): MemoryFile[] {
  const rulesDir = projectRulesDir(dir);
  // The unconditional walk sees conditional rules too; its own pass keeps
  // them available to the matching walk until both are done.
  const unconditionalPass = forkLoadPass(request.pass);
  const out = loadUnconditionalRules({ ...request, pass: unconditionalPass, dir: rulesDir });
  if (targetPath !== undefined) {
    out.push(...loadMatchingRules({ ...request, dir: rulesDir, targetPath, globBase: dir }));
  }
  for (const path of unconditionalPass.processed) request.pass.processed.add(path);
  return out;
}

/** Opts the directories given with `--add-dir` into instruction file loading. */
const ADDED_DIRECTORY_INSTRUCTIONS_ENV = "OTHERSIDE_ADDITIONAL_DIRECTORIES_INSTRUCTIONS";

function addedDirectories(cwd: string): string[] {
  if (!isEnvTruthy(process.env[ADDED_DIRECTORY_INSTRUCTIONS_ENV])) return [];
  return readCliWorkingDirectories(cwd);
}

export interface SessionInstructions {
  files: MemoryFile[];
  /** True when no directory on the walk has its own instruction file, so the fallback ones load. */
  usesFallback: boolean;
}

/**
 * Every instruction file a session at `cwd` starts with, in prompt order:
 * managed policy, the user's own, then each directory from the top of the
 * filesystem down to `cwd` (its instruction file, rules, then local file),
 * then each directory given with `--add-dir` when opted in, then the
 * auto-memory index. Imports outside `cwd` load once the project allowed
 * them, or when `externalImports` says so.
 */
export function loadSessionInstructions(
  cwd: string,
  options: { externalImports?: boolean } = {},
): SessionInstructions {
  const pass = newLoadPass(cwd, options.externalImports ?? areExternalImportsAllowed(cwd));
  const files = [...managedFiles(pass), ...userFiles(pass)];
  const exclusion = worktreeAncestryExclusion(cwd);
  const walk = walkAncestors(cwd).map((dir) => {
    const includeCheckedIn = !insideExclusionBand(dir, exclusion);
    return { dir, includeCheckedIn, files: loadDirectoryFiles(dir, pass, { includeCheckedIn }) };
  });
  const usesFallback = !walk.some((step) => hasOwnInstructions(step.files));
  for (const step of walk) {
    if (usesFallback && step.includeCheckedIn) loadFallbackInstructions(step.dir, step.files, pass);
    files.push(...step.files.instructions, ...step.files.rules, ...step.files.local);
  }
  for (const dir of addedDirectories(cwd)) {
    const added = loadDirectoryFiles(dir, pass, { includeCheckedIn: true });
    files.push(...added.instructions, ...added.rules, ...added.local);
  }
  const auto = autoMemFile(cwd, pass);
  if (auto !== null) files.push(auto);
  return { files, usesFallback };
}

export function collectMemoryFiles(cwd: string): MemoryFile[] {
  return loadSessionInstructions(cwd).files;
}
