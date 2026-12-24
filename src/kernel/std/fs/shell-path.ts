import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { isWindows } from "../proc/platform.ts";
import { findShell } from "../proc/shell.ts";

const DRIVE_FOLDER = /^(?:\/proc)?(?:\/cygdrive)?\/([A-Za-z])(?=\/|$)/;
const DRIVE_WITHOUT_ROOT = /^([A-Za-z]):(?![\\/])/;
const TEMPORARY_FOLDER = /^\/tmp(?=\/|$)/;

/** The folder Git Bash shows as `/`: the one holding the `bin` its bash runs from. */
function gitBashRoot(shellPath: string): string {
  const bin = win32.dirname(shellPath);
  const parent = win32.dirname(bin);
  return win32.basename(parent).toLowerCase() === "usr" ? win32.dirname(parent) : parent;
}

/**
 * The file a path names when Git Bash on Windows opens it, spelled the way Windows does:
 * drives are folders there (`/c/x`), `C:x` starts at the drive's root, and any other
 * rooted path lies under Git's own folder, never under the current drive. Paths that
 * mean the same to both, relative and `~` ones included, come back as written.
 */
export function windowsPathOfShellPath(path: string, shellPath: string | null): string {
  if (DRIVE_WITHOUT_ROOT.test(path))
    return win32.normalize(`${path.slice(0, 2)}\\${path.slice(2)}`);
  if (!path.startsWith("/") || path.startsWith("//")) return path;
  const drive = DRIVE_FOLDER.exec(path);
  if (drive?.[1]) {
    return win32.normalize(`${drive[1].toUpperCase()}:\\${path.slice(drive[0].length)}`);
  }
  if (TEMPORARY_FOLDER.test(path)) return win32.join(tmpdir(), path.slice("/tmp".length));
  return shellPath === null ? path : win32.join(gitBashRoot(shellPath), path);
}

/** A path written in a shell command or printed by the shell, as this system names the file. */
export function pathFromShell(path: string): string {
  return isWindows() ? windowsPathOfShellPath(path, findShell()) : path;
}
