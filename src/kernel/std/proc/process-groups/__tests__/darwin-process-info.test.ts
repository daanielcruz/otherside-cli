import { describe, expect, test } from "bun:test";
import { darwinNativeProcessTable } from "@/kernel/std/proc/process-groups/darwin-process-info.ts";
import { readProcessRow } from "@/kernel/std/proc/process-groups/table.ts";

describe.skipIf(process.platform !== "darwin")("the in-process process table", () => {
  test("names the same identity and state as the process lister", () => {
    const native = darwinNativeProcessTable();
    const child = Bun.spawn(["/bin/sh", "-c", "kill -STOP $$; exec sleep 30"], { detached: true });
    try {
      let row = native?.readRow(child.pid);
      for (let attempt = 0; !row?.stopped && attempt < 50; attempt++) {
        Bun.sleepSync(10);
        row = native?.readRow(child.pid);
      }
      const listed = readProcessRow(child.pid);
      expect(row).toEqual({ ...listed!, name: row!.name });
      expect(row?.stopped).toBe(true);
      expect(native?.readTable().some((entry) => entry.pid === child.pid)).toBe(true);
    } finally {
      process.kill(-child.pid, "SIGKILL");
    }
  });

  test("has no row for a process that is gone", async () => {
    const child = Bun.spawn(["/usr/bin/true"]);
    await child.exited;
    expect(darwinNativeProcessTable()?.readRow(child.pid)).toBeUndefined();
  });
});
