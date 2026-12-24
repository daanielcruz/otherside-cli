import type { UserConfig } from "@/kernel/config/config.ts";
import type { HookOutcome } from "./exec.ts";
import {
  fireUserPromptSubmitHooks,
  listHookEntries,
  type PromptHookResult,
  promptHookBlocks,
} from "./handler.ts";

export interface ScreeningFingerprint {
  hooks: string;
  permissionMode: string;
}

/** What screens a prompt sent right now: the UserPromptSubmit hooks and the permission mode. */
export function screeningFingerprint(
  config: UserConfig,
  permissionMode: string,
): ScreeningFingerprint {
  return {
    hooks: JSON.stringify([
      ...(config.hooks?.userPromptSubmit ?? []),
      ...listHookEntries("userPromptSubmit"),
    ]),
    permissionMode,
  };
}

/**
 * Whether an answer given under `screened` can no longer be trusted: the hooks
 * changed, or the permission mode changed while there are hooks for it to matter to.
 */
export function screeningStale(
  screened: ScreeningFingerprint,
  fresh: ScreeningFingerprint,
): boolean {
  if (screened.hooks !== fresh.hooks) return true;
  return screened.permissionMode !== fresh.permissionMode && fresh.hooks !== "[]";
}

export type PromptScreening = PromptHookResult &
  ({ blocked: false } | { blocked: true; blocking: HookOutcome; reason: string });

export function screenUserPrompt(
  config: UserConfig,
  text: string,
): PromptScreening | Promise<PromptScreening> {
  if (!config.hooks?.userPromptSubmit?.length && listHookEntries("userPromptSubmit").length === 0)
    return { blocked: false, outcomes: [], additionalContext: [], warnings: [] };
  return fireUserPromptSubmitHooks(config, text).then((result) => {
    const blocking = result.outcomes.find(promptHookBlocks);
    if (!blocking) return { ...result, blocked: false };
    return { ...result, blocked: true, blocking, reason: promptBlockReason(blocking) };
  });
}

function promptBlockReason(outcome: HookOutcome): string {
  if (outcome.kind === "non_zero_exit") return outcome.stderr.trim() || "No stderr output";
  if (outcome.kind === "prompt_blocked") return outcome.reason;
  return outcome.kind;
}
