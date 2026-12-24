import { expect, test } from "bun:test";
import { readProcessRow, readProcessTable, readProcessTableAsync } from "../table.ts";

test.skipIf(process.platform !== "win32")(
  "a running process is never reported as absent, whatever `ps` is on PATH",
  async () => {
    expect(readProcessRow(process.pid)).toBeNull();
    expect(readProcessTable()).toBeNull();
    expect(await readProcessTableAsync()).toBeNull();
  },
);
