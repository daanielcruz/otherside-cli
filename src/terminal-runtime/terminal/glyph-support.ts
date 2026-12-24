import { env } from "@/kernel/std/proc/env.ts";

export function canRenderGeometricShapesCleanly(terminal = env.terminal): boolean {
  return terminal !== "ghostty";
}

/** The Linux console's font has no subscript digits; every other terminal draws them in one cell. */
export function canRenderSubscriptDigits(terminal = env.terminal): boolean {
  return terminal !== "linux";
}
