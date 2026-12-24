import type { MutableRef } from "@/kernel/std/types/state.ts";

// Turn-scoped gates shared by the render root and the dispatch loop.
export const quotaHandledForTurnRef: MutableRef<boolean> = { current: false };
export const compactTerminalRef: MutableRef<boolean> = { current: false };
