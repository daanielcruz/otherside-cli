import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installNativeHelper } from "@/kernel/std/fs/native-helper.ts";

const fixture = Buffer.from("fixture");
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "native-helper-"));
});
afterEach(async () => {
  await rm(root, { force: true, recursive: true });
});

function installHelper(bytes: Uint8Array, directory: string): Promise<string> {
  return installNativeHelper("helper", bytes, directory);
}

const posixTest = test.skipIf(process.platform === "win32");
posixTest(
  "concurrent calls install one private helper and revalidate its digest on reuse",
  async () => {
    const [first, second] = await Promise.all([
      installHelper(fixture, root),
      installHelper(fixture, root),
    ]);
    expect(first).toBe(second);
    expect((await stat(dirname(first))).mode & 0o777).toBe(0o700);
    expect((await stat(first)).mode & 0o777).toBe(0o700);
    await writeFile(first, "changed");
    await expect(installHelper(fixture, root)).rejects.toThrow("integrity");
  },
);

posixTest("rejects public modes and symlinks even with matching bytes", async () => {
  const path = await installHelper(fixture, root);
  await chmod(path, 0o755);
  await expect(installHelper(fixture, root)).rejects.toThrow("integrity");
  await chmod(path, 0o700);
  await rename(path, `${path}.copy`);
  await symlink(`${path}.copy`, path);
  await expect(installHelper(fixture, root)).rejects.toThrow();
  await chmod(dirname(path), 0o755);
  await expect(installHelper(fixture, root)).rejects.toThrow("private helper directory");
});
