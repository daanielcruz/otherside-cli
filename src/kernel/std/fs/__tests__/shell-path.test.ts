import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { win32 } from "node:path";
import { pathFromShell, windowsPathOfShellPath } from "@/kernel/std/fs/shell-path.ts";

const GIT_BASH = "C:\\Program Files\\Git\\bin\\bash.exe";

describe("a path as Git Bash on Windows opens it", () => {
  test.each([
    ["/c/Users/fixture/a.txt", "C:\\Users\\fixture\\a.txt"],
    ["/D/work", "D:\\work"],
    ["/c", "C:\\"],
    ["/cygdrive/c/work", "C:\\work"],
    ["/proc/cygdrive/c/work", "C:\\work"],
    ["/c/work/../other", "C:\\other"],
    ["C:work\\a.txt", "C:\\work\\a.txt"],
    ["c:", "c:\\"],
    ["/etc/hosts", "C:\\Program Files\\Git\\etc\\hosts"],
    ["/", "C:\\Program Files\\Git\\"],
    ["/config", "C:\\Program Files\\Git\\config"],
  ])("%s", (written, opened) => {
    expect(windowsPathOfShellPath(written, GIT_BASH)).toBe(opened);
  });

  test("the root is Git's folder whichever of its two shells runs", () => {
    const nested = "C:\\Program Files\\Git\\usr\\bin\\bash.exe";
    expect(windowsPathOfShellPath("/etc/hosts", nested)).toBe(
      windowsPathOfShellPath("/etc/hosts", GIT_BASH),
    );
  });

  test("/tmp is the user's temporary folder", () => {
    expect(windowsPathOfShellPath("/tmp/a.txt", GIT_BASH)).toBe(win32.join(tmpdir(), "a.txt"));
    expect(windowsPathOfShellPath("/tmpfile", GIT_BASH)).toBe("C:\\Program Files\\Git\\tmpfile");
  });

  test.each([
    "src/a.ts",
    "../a.ts",
    "..\\a.ts",
    "~/a.ts",
    "C:\\work",
    "C:/work",
    "//server/share",
  ])("%s is the same to both", (written) => {
    expect(windowsPathOfShellPath(written, GIT_BASH)).toBe(written);
  });
});

test.skipIf(process.platform === "win32")("elsewhere the shell and the system agree", () => {
  for (const written of ["/c/work", "C:work", "/tmp/a", "src/a.ts"])
    expect(pathFromShell(written)).toBe(written);
});
