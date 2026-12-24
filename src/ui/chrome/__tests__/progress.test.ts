import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  COMPACT_MAX_RATIO,
  compactProgressRatio,
  SHIMMER_PAINT_MS,
  SHIMMER_TICK_MS,
  shimmerColumnForTime,
  spinnerFrame,
  stillRunningSuffix,
  turnCompletionText,
} from "@/ui/chrome/progress/index.ts";

describe("progress animation cadence", () => {
  it("keeps the spinner on its 120ms frame cadence", () => {
    expect(spinnerFrame(0)).toBe("◰");
    expect(spinnerFrame(119)).toBe("◰");
    expect(spinnerFrame(120)).toBe("◳");
  });

  it("moves shimmer every 40ms without increasing paint frequency", () => {
    expect(SHIMMER_TICK_MS).toBe(40);
    expect(SHIMMER_PAINT_MS).toBe(100);
    expect(shimmerColumnForTime(0, 10)).toBe(-10);
    expect(shimmerColumnForTime(39, 10)).toBe(-10);
    expect(shimmerColumnForTime(40, 10)).toBe(-9);
  });

  it("caps compact progress under 100%", () => {
    expect(compactProgressRatio(0)).toBe(0);
    expect(compactProgressRatio(Number.MAX_SAFE_INTEGER)).toBe(COMPACT_MAX_RATIO);
  });
});

describe("turn completion line", () => {
  const priorLocale = process.env.LC_ALL;
  beforeAll(() => {
    process.env.LC_ALL = "en_US.UTF-8";
  });
  afterAll(() => {
    if (priorLocale === undefined) delete process.env.LC_ALL;
    else process.env.LC_ALL = priorLocale;
  });

  it("appends the done time to the duration", () => {
    expect(turnCompletionText(5_000, new Date())).toMatch(/^Floated for 5s · done \S/);
  });

  it("names the background work still running after it, and nothing when none runs", () => {
    expect(stillRunningSuffix("1 shell")).toBe(" · 1 shell still running");
    expect(stillRunningSuffix("2 shells")).toBe(" · 2 shells still running");
    expect(stillRunningSuffix("1 background task")).toBe(" · 1 background task still running");
    expect(stillRunningSuffix(undefined)).toBe("");
  });
});
