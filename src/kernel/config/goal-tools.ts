import { loadConfigSync } from "@/kernel/config/config.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";

/**
 * Whether the model may pause the session goal and read it back. Off unless
 * the user's settings turn `goalTools` on, and only in an interactive session,
 * where a person can answer what the pause asks for.
 */
export function goalToolsEnabled(): boolean {
  return getRuntimeKind() === "interactive" && loadConfigSync().goalTools === true;
}
