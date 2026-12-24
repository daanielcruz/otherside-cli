import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withRegularFile } from "@/kernel/std/fs/read-regular-file.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

let root: string;
let path: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "regular-file-"));
  path = join(root, "sample.bin");
  writeFileSync(path, Buffer.from("0123456789abcdef"));
});
afterEach(() => removeScratch(root));

describe("an open regular file", () => {
  test("reports its size and reads a bounded range", async () => {
    const read = await withRegularFile(path, undefined, async (file) => ({
      size: file.size,
      range: (await file.readAt(4, 6)).toString(),
    }));
    expect(read).toEqual({ size: 16, range: "456789" });
  });

  test("returns only the bytes before the end of the file", async () => {
    const ranges = await withRegularFile(path, undefined, async (file) => [
      (await file.readAt(12, 10)).toString(),
      (await file.readAt(40, 4)).length,
    ]);
    expect(ranges).toEqual(["cdef", 0]);
  });

  test("reads the whole file after bounded reads", async () => {
    const whole = await withRegularFile(path, undefined, async (file) => {
      await file.readAt(8, 4);
      return (await file.readAll()).toString();
    });
    expect(whole).toBe("0123456789abcdef");
  });

  test("rejects a directory before opening it", async () => {
    await expect(withRegularFile(root, undefined, async () => "used")).rejects.toThrow(
      "regular file",
    );
  });

  test("honors cancellation before any read", async () => {
    const controller = new AbortController();
    controller.abort();
    let used = false;
    await expect(
      withRegularFile(path, controller.signal, async () => {
        used = true;
      }),
    ).rejects.toThrow();
    expect(used).toBe(false);
  });

  test("stops a bounded read once cancelled", async () => {
    const controller = new AbortController();
    await expect(
      withRegularFile(path, controller.signal, async (file) => {
        controller.abort();
        return file.readAt(0, 4);
      }),
    ).rejects.toThrow();
  });
});
