import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, normalize, parse, relative, resolve } from "node:path";

const MAX_INSTRUCTION_FILE_BYTES = 4 * 1024 * 1024;

export function canonicalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return normalize(path);
  }
}

export function isContainedWithin(candidate: string, root: string): boolean {
  const rel = relative(canonicalize(root), canonicalize(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function canonicalizeDir(path: string): string {
  let cur = normalize(path);
  const tail: string[] = [];
  while (cur !== dirname(cur)) {
    try {
      const real = realpathSync(cur);
      return tail.length === 0 ? real : resolve(real, ...tail.reverse());
    } catch {
      tail.push(cur.split("/").pop() ?? "");
      cur = dirname(cur);
    }
  }
  return normalize(path);
}

/** A regular file within the instruction size cap, read as UTF-8; anything else is null. */
export function readFileSafe(path: string): string | null {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_INSTRUCTION_FILE_BYTES) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** Directories from the top below the filesystem root down to `start`. */
export function walkAncestors(start: string): string[] {
  const dirs: string[] = [];
  let cur = resolve(start);
  const root = parse(cur).root;
  while (cur !== root) {
    dirs.push(cur);
    cur = dirname(cur);
  }
  return dirs.reverse();
}
