import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Where a directory may keep its instruction file, in precedence order. A
 * directory contributes the first of these it holds. `global` locations are
 * also read in the user config root and the managed policy root; `fallback`
 * locations load only for a project with none of the others, nor a private
 * one, anywhere on its walk, each in the place the others would have taken.
 */
const INSTRUCTION_FILES = [
  { path: "OTHERSIDE.md", role: "global" },
  { path: ".otherside/OTHERSIDE.md", role: "project" },
  { path: "CLAUDE.md", role: "global" },
  { path: ".claude/CLAUDE.md", role: "project" },
  { path: "AGENTS.md", role: "fallback" },
] as const;

/** The checked-in instruction file locations of a project directory. */
export const PROJECT_INSTRUCTION_FILES: readonly string[] = INSTRUCTION_FILES.filter(
  (file) => file.role !== "fallback",
).map((file) => file.path);

/** The instruction file locations of the user config root and the managed policy root. */
export const GLOBAL_INSTRUCTION_FILES: readonly string[] = INSTRUCTION_FILES.filter(
  (file) => file.role === "global",
).map((file) => file.path);

/** The locations a project with no checked-in or private instruction file reads instead. */
export const FALLBACK_INSTRUCTION_FILES: readonly string[] = INSTRUCTION_FILES.filter(
  (file) => file.role === "fallback",
).map((file) => file.path);

/** The private, not-checked-in variant beside a project instruction file, in precedence order. */
export const LOCAL_INSTRUCTION_FILES: readonly string[] = ["OTHERSIDE.local.md", "CLAUDE.local.md"];

/** Rules directory below a project directory or the managed policy root. */
export const PROJECT_RULES_DIR = [".otherside", "rules"] as const;

/** Rules directory below the user config root. */
export const USER_RULES_DIR = "rules";

/**
 * The path of the first location in `locations` present under `dir` as a file
 * or link and accepted by `isAvailable`. Every segment only counts when its
 * directory listing spells it exactly, so a case-insensitive filesystem cannot
 * pass `agents.md` off as `AGENTS.md`.
 */
export function instructionFileIn(
  dir: string,
  locations: readonly string[],
  isAvailable: (path: string) => boolean = () => true,
): string | null {
  for (const location of locations) {
    const path = join(dir, location);
    if (!isFileOrLink(path) || !isAvailable(path)) continue;
    if (spelledExactly(dir, location.split("/"))) return path;
  }
  return null;
}

function spelledExactly(dir: string, segments: readonly string[]): boolean {
  let current = dir;
  for (const segment of segments) {
    if (!entryNames(current).has(segment)) return false;
    current = join(current, segment);
  }
  return true;
}

function isFileOrLink(path: string): boolean {
  try {
    const stats = lstatSync(path);
    return stats.isFile() || stats.isSymbolicLink();
  } catch {
    return false;
  }
}

function entryNames(dir: string): Set<string> {
  try {
    return new Set(readdirSync(dir));
  } catch {
    return new Set();
  }
}
