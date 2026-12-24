import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVTOOL_SETTINGS } from "@/devtools/settings.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  inputLagTraceEnabled,
  recordPaintDuration,
} from "@/terminal-runtime/diagnostics/frame-latency.ts";

const commitLog = DEVTOOL_SETTINGS.commitLog.env;
const frameTiming = DEVTOOL_SETTINGS.frameTiming.env;
const original = { [commitLog]: process.env[commitLog], [frameTiming]: process.env[frameTiming] };

afterEach(() => {
  for (const [name, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function paintTrace(): string {
  const directory = mkdtempSync(join(tmpdir(), "paint-trace-"));
  const path = join(directory, "commit.log");
  process.env[commitLog] = path;
  try {
    for (const duration of [2, 10, 11]) recordPaintDuration(duration);
    return readFileSync(path, "utf8").replace(/^\d+\.\d /gm, "");
  } finally {
    removeScratch(directory);
  }
}

describe("paint timing", () => {
  it("keeps timing disabled without a commit log, even with frame timing requested", () => {
    delete process.env[commitLog];
    delete process.env[frameTiming];
    expect(inputLagTraceEnabled()).toBe(false);
    process.env[frameTiming] = "1";
    expect(inputLagTraceEnabled()).toBe(false);
  });

  it("logs only paints over 10 ms by default", () => {
    delete process.env[frameTiming];
    expect(paintTrace()).toBe("SLOW_PAINT 11.0ms\n");
  });

  it("logs every paint in the same format when requested", () => {
    process.env[frameTiming] = "1";
    expect(paintTrace()).toBe("SLOW_PAINT 2.0ms\nSLOW_PAINT 10.0ms\nSLOW_PAINT 11.0ms\n");
  });
});
