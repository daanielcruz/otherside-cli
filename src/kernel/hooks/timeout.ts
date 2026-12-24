import type { HookEntry } from "@/kernel/std/types/hook-entry.ts";
import type { HookEvent } from "./events.ts";

// Hook definitions declare `timeout` in SECONDS. Absent or unusable values fall
// back to the per-event default: tool lifecycle hooks get the
// long budget because they gate a tool call that may legitimately take minutes,
// every other event gets the short one.
export const TOOL_HOOK_TIMEOUT_SECONDS = 600;
export const HOOK_TIMEOUT_SECONDS = 60;

export function defaultHookTimeoutSeconds(event: HookEvent): number {
  if (event === "preModelSwitch" || event === "postModelSwitch") return 30;
  return event === "preToolUse" ||
    event === "postToolUse" ||
    event === "postToolUseFailure" ||
    event === "postToolBatch" ||
    event === "permissionRequest"
    ? TOOL_HOOK_TIMEOUT_SECONDS
    : HOOK_TIMEOUT_SECONDS;
}

export function hookTimeoutSeconds(entry: HookEntry, event: HookEvent): number {
  const declared = entry.timeout;
  if (typeof declared === "number" && Number.isFinite(declared) && declared > 0) return declared;
  return defaultHookTimeoutSeconds(event);
}

export function hookTimeoutMs(entry: HookEntry, event: HookEvent): number {
  return Math.max(1, Math.round(hookTimeoutSeconds(entry, event) * 1000));
}

// Session-end hooks hold the terminal of someone who has already left, so together they
// get a short budget: the longest `timeout` one of them declares, within the ceiling.
const SESSION_END_BUDGET_MS = 1_500;
const SESSION_END_BUDGET_CEILING_MS = 60_000;

export function sessionEndBudgetMs(entries: readonly HookEntry[]): number {
  const configured = Number(process.env.OTHERSIDE_SESSION_END_HOOKS_TIMEOUT_MS);
  if (Number.isFinite(configured) && configured > 0) return configured;
  const longest = Math.max(0, ...entries.map((entry) => (entry.timeout ?? 0) * 1_000));
  return Math.max(SESSION_END_BUDGET_MS, Math.min(longest, SESSION_END_BUDGET_CEILING_MS));
}
