import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/**
 * The checkout a git working tree belongs to: the tree itself for a main
 * checkout or a submodule, the main checkout for a linked worktree. Read from
 * git's own files. A folder's `.git` file is the folder's to write, so a
 * pointer counts only when the shared git directory lists it as one of its
 * worktrees and that entry points back at this tree.
 */
export function checkoutRootOf(treeRoot: string): string {
  try {
    const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(join(treeRoot, ".git"), "utf8"));
    if (!pointer?.[1]) return treeRoot;
    const adminDir = resolve(treeRoot, pointer[1]);
    const commonDir = resolve(adminDir, readRegularFile(join(adminDir, "commondir")));
    if (resolve(dirname(adminDir)) !== join(commonDir, "worktrees")) return treeRoot;
    const backlink = realpathSync(resolve(adminDir, readRegularFile(join(adminDir, "gitdir"))));
    if (backlink !== join(realpathSync(treeRoot), ".git")) return treeRoot;
    // A bare repository's worktrees share the git directory itself.
    return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
  } catch {
    return treeRoot;
  }
}

function readRegularFile(path: string): string {
  if (!lstatSync(path).isFile()) throw new Error(`not a regular file: ${path}`);
  return readFileSync(path, "utf8").trim();
}
