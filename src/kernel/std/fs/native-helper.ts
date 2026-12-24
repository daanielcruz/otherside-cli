import { constants, type Stats } from "node:fs";
import { lstat, mkdir, mkdtemp, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isErrno } from "@/kernel/std/errno.ts";

const PRIVATE_MODE = 0o700;

function isPrivate(stat: Stats): boolean {
  // Windows keeps no POSIX owner or mode; the digest alone vouches for the file there.
  if (process.platform === "win32") return true;
  return stat.uid === process.getuid?.() && (stat.mode & 0o7777) === PRIVATE_MODE;
}

async function verifyDirectory(path: string): Promise<void> {
  const stat = await lstat(path);
  if (!stat.isDirectory() || !isPrivate(stat)) {
    throw new Error("A native helper needs a private helper directory (mode 0700).");
  }
}

/**
 * Writes an executable the compiled cli carries to `<root>/<name>-<sha256>/<name>`, once, and
 * returns its path. The bytes there are checked before every use: a changed, public or linked
 * file is never executed or repaired in place.
 */
export async function installNativeHelper(
  name: string,
  bytes: Uint8Array,
  root: string,
): Promise<string> {
  const digest = Bun.CryptoHasher.hash("sha256", bytes, "hex");
  const directory = join(root, `${name}-${digest}`);
  const executable = join(directory, name);
  await mkdir(root, { recursive: true, mode: PRIVATE_MODE });
  await verifyDirectory(root);
  try {
    await verifyDirectory(directory);
    await lstat(executable);
  } catch (error) {
    if (!isErrno(error, "ENOENT")) throw error;
    // Publish the complete directory. A concurrent installer cannot replace a
    // nonempty winner and unlink its executable during integrity verification.
    const staging = await mkdtemp(join(root, `${name}-`));
    try {
      await writeFile(join(staging, name), bytes, { mode: PRIVATE_MODE, flag: "wx" });
      await rename(staging, directory);
    } catch (error) {
      if (!isErrno(error, "EEXIST") && !isErrno(error, "ENOTEMPTY")) throw error;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    await verifyDirectory(directory);
  }

  const file = await open(
    executable,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      !isPrivate(stat) ||
      stat.nlink !== 1 ||
      stat.size !== bytes.length ||
      Bun.CryptoHasher.hash("sha256", await file.readFile(), "hex") !== digest
    ) {
      throw new Error(`The ${name} helper failed its integrity check.`);
    }
  } finally {
    await file.close();
  }
  return executable;
}
