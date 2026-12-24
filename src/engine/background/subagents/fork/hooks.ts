import type { ParsedHookEntry, ParsedHooks } from "@/engine/agents/frontmatter.ts";
import { backgroundWorkForHooks } from "@/engine/background/hook-background-work.ts";
import { agentTranscriptPathForCwd, sessionPathForCwd } from "@/engine/session/paths.ts";
import type { HookEvent, SubagentStopCtx } from "@/kernel/hooks/events.ts";
import { fireHookEntries, handlersFromHookMap } from "@/kernel/hooks/handler.ts";
import type { HookHandler } from "@/kernel/hooks/index.ts";
import { addSessionHook, listSessionHooks } from "@/kernel/hooks/session-registry.ts";
import type { HookEntry } from "@/kernel/std/types/hook-entry.ts";
import { lastAssistantText, type Message } from "@/kernel/std/types/message.ts";
import { permissionModeToWire } from "@/kernel/std/types/permission-mode.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const HOOK_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "userPromptSubmit",
  "stop",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "postCompact",
]);

export function registerAgentHooks(
  forkId: string,
  _sessionId: string,
  hooks: ParsedHooks | null | undefined,
  via: string,
): HookHandler[] {
  if (!hooks) return [];
  const byEvent: Partial<Record<HookEvent, HookEntry[]>> = {};
  for (const [rawEvent, parsedEntries] of Object.entries(hooks)) {
    const event = (rawEvent === "stop" ? "subagentStop" : rawEvent) as HookEvent;
    if (!HOOK_EVENTS.has(event)) continue;
    for (const parsed of parsedEntries) {
      const entry = hookEntryFromParsed(parsed);
      if (!entry) continue;
      addSessionHook(forkId, event, { entry, via });
      const list = byEvent[event] ?? [];
      list.push(entry);
      byEvent[event] = list;
    }
  }
  return handlersFromHookMap(byEvent);
}

function hookEntryFromParsed(parsed: ParsedHookEntry): HookEntry | null {
  if (parsed.type === "prompt") {
    if (!parsed.prompt) return null;
    return {
      type: "prompt",
      matcher: parsed.matcher,
      prompt: parsed.prompt,
      ...(parsed.timeout !== undefined ? { timeout: parsed.timeout } : {}),
    };
  }
  if (!parsed.command) return null;
  return {
    matcher: parsed.matcher,
    command: parsed.command,
    ...(parsed.timeout !== undefined ? { timeout: parsed.timeout } : {}),
  };
}

export async function fireSubagentStartHooks(
  forkId: string,
  sessionId: string,
  agentType: string,
): Promise<void> {
  const entries = listSessionHooks(forkId, "subagentStart").map((e) => e.entry);
  if (entries.length === 0) return;
  try {
    await fireHookEntries(entries, {
      kind: "subagentStart",
      ctx: { sessionId, subagentId: forkId, agentType },
    });
  } catch {}
}

/** What a SubagentStop hook receives when the fork's run ends. */
export function subagentStopInput(
  ctx: Pick<RequestContext, "sessionId" | "cwd" | "originalCwd" | "permissionMode">,
  run: { forkId: string; agentType: string; messages: readonly Message[] },
): SubagentStopCtx {
  const storageCwd = ctx.originalCwd ?? ctx.cwd;
  const lastAssistantMessage = lastAssistantText(run.messages);
  return {
    sessionId: ctx.sessionId,
    transcriptPath: sessionPathForCwd(storageCwd, ctx.sessionId),
    cwd: ctx.cwd,
    permissionMode: permissionModeToWire(ctx.permissionMode),
    agentId: run.forkId,
    agentType: run.agentType,
    agentTranscriptPath: agentTranscriptPathForCwd(storageCwd, ctx.sessionId, run.forkId),
    stopHookActive: false,
    ...(lastAssistantMessage !== undefined ? { lastAssistantMessage } : {}),
    ...backgroundWorkForHooks(ctx.sessionId),
  };
}

export async function fireSubagentStopHooks(input: SubagentStopCtx): Promise<void> {
  const entries = listSessionHooks(input.agentId, "subagentStop").map((e) => e.entry);
  if (entries.length === 0) return;
  try {
    await fireHookEntries(entries, { kind: "subagentStop", ctx: input });
  } catch {}
}
