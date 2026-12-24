import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { FOREGROUND_PROGRESS_THRESHOLD_MS } from "@/engine/background/tasks/background-controllers.ts";
import type { OutputProgress } from "@/engine/tools/_infra/spill-buffer.ts";
import { fullTextProgress } from "@/engine/tools/builtins/exec.ts";
import { makeBashProgressSink } from "@/engine/tools/builtins/foreground.ts";
import type { ToolProgress } from "@/kernel/std/types/events.ts";

const TWO_MINUTES_MS = 120_000;

/** The last progress text a sink reports for `progress`, `elapsedMs` after the command started. */
function reportedAfter(
  elapsedMs: number,
  progress: OutputProgress,
  requestedTimeoutMs?: number,
): string | undefined {
  let reported: string | undefined;
  const report = makeBashProgressSink((event: ToolProgress) => {
    if (event.kind === "text") reported = event.text;
  }, requestedTimeoutMs);
  jest.advanceTimersByTime(elapsedMs);
  report?.(progress);
  return reported;
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
});

describe("a running command's progress", () => {
  it("reports nothing before the command has run 2s", () => {
    expect(reportedAfter(FOREGROUND_PROGRESS_THRESHOLD_MS - 1, fullTextProgress(""))).toBe(
      undefined,
    );
  });

  it("reads as Running… with its elapsed time once it has, while it prints nothing", () => {
    expect(reportedAfter(FOREGROUND_PROGRESS_THRESHOLD_MS, fullTextProgress(""))).toBe(
      "Running… (2s)",
    );
  });

  it("names the timeout beside the elapsed time when the call set one", () => {
    expect(reportedAfter(3_000, fullTextProgress(""), TWO_MINUTES_MS)).toBe(
      "Running… (3s · timeout 2m)",
    );
  });

  it("shows a short output whole over its elapsed time", () => {
    expect(reportedAfter(3_000, fullTextProgress("started\n"))).toBe("started\n(3s)");
  });

  it("counts the lines above the last five it shows", () => {
    const lines = Array.from({ length: 8 }, (_, index) => `line ${index + 1}`);

    expect(reportedAfter(3_000, fullTextProgress(`${lines.join("\n")}\n`))).toBe(
      `${lines.slice(3).join("\n")}\n+3 lines (3s)`,
    );
  });

  it("gives a count and the size once the output outgrows what it keeps", () => {
    const progress: OutputProgress = {
      tailText: "last\n",
      spilledChars: 300 * 1024,
      spilledNewlines: 40,
    };

    expect(reportedAfter(3_000, progress)).toBe("last\n~41 lines (3s) 300KB");
  });
});
