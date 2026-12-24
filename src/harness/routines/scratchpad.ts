import { mkdirSync, realpathSync } from "node:fs";
import type { LayerContext } from "@/harness/composer/types.ts";
import { projectSlug } from "@/kernel/std/fs/paths.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

/** Whose folder it is: a session, seen from the directory it was started in. */
type ScratchpadOwner = Pick<RequestContext, "cwd" | "originalCwd" | "sessionId">;

function getTmpBase(): string {
  try {
    return realpathSync("/tmp");
  } catch {
    return "/tmp";
  }
}

const createdDirs = new Set<string>();

export function ensureScratchpadDir(dir: string): void {
  if (createdDirs.has(dir)) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    createdDirs.add(dir);
  } catch {
    // Errors creating -> still name the directory (do not throw).
  }
}

// Boot/session-switch hook: create the dir eagerly so it exists before the
// first prompt render (render still ensures as a fallback).
export function initScratchpadDir(cwd: string, sessionId: string): void {
  ensureScratchpadDir(scratchpadDirFor(cwd, sessionId));
}

export function scratchpadDirFor(cwd: string, sessionId: string): string {
  const envDir = process.env.OTHERSIDE_SCRATCHPAD_DIR?.trim();
  if (envDir) return envDir;

  const tmpBase = getTmpBase();
  const uid = process.getuid?.() ?? 0;
  const sanitizedCwd = projectSlug(cwd);
  return `${tmpBase}/otherside-${uid}/${sanitizedCwd}/${sessionId}/scratchpad`;
}

export function scratchpadDir(owner: ScratchpadOwner): string {
  // Keyed to the pre-isolation cwd: worktree forks rewrite ctx.cwd but must
  // share the spawning project's scratchpad.
  return scratchpadDirFor(owner.originalCwd ?? owner.cwd, owner.sessionId);
}

/** The session's own scratchpad, there to be written to. */
export function openScratchpad(owner: ScratchpadOwner): string {
  const dir = scratchpadDir(owner);
  ensureScratchpadDir(dir);
  return dir;
}

/** A fork's own scratchpad, beside the one of the session it runs in. */
export function openForkScratchpad(owner: ScratchpadOwner, forkId: string): string {
  return openScratchpad({ ...owner, sessionId: `${owner.sessionId}/${forkId}` });
}

/**
 * The Environment entry that names a scratchpad: the one the conversation opened
 * with, which in a copied conversation is the original's, or the session's own.
 */
export function scratchpadEnvironmentEntry(ctx: LayerContext): string {
  return scratchpadSection(ctx.scratchpad ?? openScratchpad(ctx));
}

export function scratchpadSection(dir: string): string {
  return `Scratchpad directory: ${dir}

Always write temporary files, intermediate results, and disposable outputs to this session's scratchpad instead of \`/tmp\` or other system temp directories.

**The scratchpad can be cleared at any time.** Always save scripts and permanent work in the project root.

When referencing a scratchpad file, provide its complete absolute path. Use \`/tmp\` only if explicitly requested by the user.`;
}
