import { readFileSync } from "node:fs";
import {
  buildSubagentEnvTail,
  SUBAGENT_NOTES,
} from "@/engine/background/subagents/fork/env-tail.ts";
import type { ForkSpec } from "@/engine/background/subagents/fork/types.ts";
import {
  defaultComposeForkSystem,
  defaultComposeForkUserBlock,
} from "@/engine/contract/defaults/fork-compose.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { agentAvailability, announceAvailability } from "@/engine/session/availability/index.ts";
import { announceOpeningChanges } from "@/engine/session/opening/index.ts";
import type { ProviderToolDeclaration } from "@/engine/translator/index.ts";
import { isBackgroundSession } from "@/harness/routines/bg-session.ts";
import { openForkScratchpad, scratchpadDir } from "@/harness/routines/scratchpad.ts";
import type { AvailabilityNotice } from "@/kernel/std/types/availability-notice.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { OpeningNotice } from "@/kernel/std/types/opening-notice.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export function composeForkSystem(input: {
  ctx: RequestContext;
  name: string;
  body: string;
  firstPrompt: string;
  previousRequestId?: string;
}): ContentBlock[] {
  const interpolatedBody = interpolatePlatformPrompts(input.body);
  const envTail = `${SUBAGENT_NOTES}\n\n${buildSubagentEnvTail(input.ctx)}`;
  const fn = getProviderConfig(input.ctx.provider)?.composeForkSystem ?? defaultComposeForkSystem;
  return fn(
    {
      name: input.name,
      body: interpolatedBody,
      firstPrompt: input.firstPrompt,
      envTail,
      ...(input.previousRequestId ? { previousRequestId: input.previousRequestId } : {}),
    },
    input.ctx,
  );
}

/**
 * Tells the agent what changed in what it can load with its own ToolSearch,
 * at the end of its conversation: the full set at creation, then each change.
 * A tool its definition declares outright is never announced as loadable.
 * Returns the notice to record, or null when nothing changed.
 */
export function announceForkAvailability(
  fork: Message[],
  ctx: RequestContext,
  spec: ForkSpec,
  declarations: readonly ProviderToolDeclaration[],
): AvailabilityNotice | null {
  const declaredOutright = new Set(
    (spec.extraDeclarations ?? []).map((declaration) => declaration.name),
  );
  // The agent's own search scope decides what it can load, whatever the caller's.
  const agentScope: RequestContext = {
    ...ctx,
    forkAllowSet: spec.allowSet,
    forkDeferredAllow: spec.deferredAllow,
  };
  const current = agentAvailability(
    agentScope,
    declarations.map((declaration) => declaration.name),
    declaredOutright,
  );
  return announceAvailability(fork, current);
}

/**
 * Tells a fork which scratchpad is its own, at the end of the conversation it
 * carries. Returns the notice to record, or null when it already knows.
 */
export function announceForkScratchpad(
  fork: Message[],
  ctx: RequestContext,
  forkId: string,
): OpeningNotice | null {
  if (isBackgroundSession()) return null;
  const inherited = { cwd: ctx.cwd, files: [], scratchpad: scratchpadDir(ctx) };
  return announceOpeningChanges(fork, inherited, { scratchpad: openForkScratchpad(ctx, forkId) });
}

function isWsl(): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const procVersion = readFileSync("/proc/version", "utf8");
    const lower = procVersion.toLowerCase();
    return lower.includes("microsoft") || lower.includes("wsl");
  } catch {
    return false;
  }
}

function interpolatePlatformPrompts(prompt: string): string {
  const isWindowsOrWsl = process.platform === "win32" || isWsl();
  const shellTool = isWindowsOrWsl ? "PowerShell" : "Bash";
  const findGuideline = isWindowsOrWsl
    ? "- Use Glob for broad file pattern matching"
    : "- Use `find` via Bash for broad file pattern matching";
  const grepGuideline = isWindowsOrWsl
    ? "- Use Grep for searching file contents with regex"
    : "- Use `grep` via Bash for searching file contents with regex";
  const readOnlyCmds = isWindowsOrWsl
    ? "Get-ChildItem, git status, git log, git diff, Get-Content, Select-Object -First/-Last"
    : "ls, git status, git log, git diff, find, grep, cat, head, tail";
  const blockedCmds = isWindowsOrWsl
    ? "New-Item, Remove-Item, Copy-Item, Move-Item, git add, git commit, npm install, pip install"
    : "mkdir, touch, rm, cp, mv, git add, git commit, npm install, pip install";
  const searchToolsHint = isWindowsOrWsl
    ? "Glob, Grep, and Read"
    : "Bash (`find`, `grep`, `rg`) and Read";

  return prompt
    .replaceAll("{{shellTool}}", shellTool)
    .replaceAll("{{findGuideline}}", findGuideline)
    .replaceAll("{{grepGuideline}}", grepGuideline)
    .replaceAll("{{readOnlyCmds}}", readOnlyCmds)
    .replaceAll("{{blockedCmds}}", blockedCmds)
    .replaceAll("{{searchToolsHint}}", searchToolsHint);
}

export function composeForkUserBlock(ctx: RequestContext, prompt: string): ContentBlock {
  const fn = getProviderConfig(ctx.provider)?.composeForkUserBlock ?? defaultComposeForkUserBlock;
  return fn(prompt, ctx);
}
