import { appendFileSync } from "node:fs";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { devtoolBoolean, devtoolPath } from "@/devtools/settings.ts";

const SLOW_PAINT_MS = 10;

export function inputLagTraceEnabled(): boolean {
  return devtoolPath("commitLog") !== undefined;
}

export function recordPaintDuration(durationMs: number): void {
  if (durationMs > SLOW_PAINT_MS || devtoolBoolean("frameTiming")) {
    recordInputLag("paint", durationMs);
  }
}

export function recordInputLag(kind: string, durationMs: number): void {
  const path = devtoolPath("commitLog");
  if (!path) return;
  const ts = performance.now();
  appendFileSync(path, `${ts.toFixed(1)} SLOW_${kind.toUpperCase()} ${durationMs.toFixed(1)}ms\n`);
}

let eventLoopHistogram: ReturnType<typeof monitorEventLoopDelay> | undefined;

export function startEventLoopMonitor(): void {
  if (eventLoopHistogram || !inputLagTraceEnabled()) return;
  try {
    eventLoopHistogram = monitorEventLoopDelay({ resolution: 20 });
    eventLoopHistogram.enable();
  } catch {}
}
