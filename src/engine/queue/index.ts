import { registerMainInbox } from "@/engine/agents/main-inbox.ts";
import { dispatchSubagent } from "@/engine/background/subagents/dispatcher.ts";
import {
  type CompactOrchestrationDeps,
  type CompactState,
  type ForceCompactOptions,
  type ForceCompactResult,
  forceCompact as forceCompactImpl,
} from "@/engine/queue/runtime/compact/orchestration.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { runTurn as runTurnImpl, type TurnLoopHost } from "@/engine/queue/runtime/turn/loop.ts";
import type { AgentDeps, TurnDirective } from "@/engine/queue/runtime/turn/types.ts";
import { clearLastUsage } from "@/engine/session/compact/last-usage.ts";
import { appendRecord, nowIso } from "@/engine/session/index.ts";
import {
  closeSystemInjections,
  type SystemInjectionClosing,
} from "@/engine/session/system-injection-store.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { registerAgentHookRunner } from "@/kernel/hooks/exec.ts";
import { fireDirectoryAddedHooksInBackground } from "@/kernel/hooks/handler.ts";
import {
  canonicalizeWorkingDirectory,
  readCliWorkingDirectories,
} from "@/kernel/std/fs/working-directories.ts";
import type { AgentEvent, DrainedQueuedMessage } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { PromptPosition } from "@/kernel/std/types/prompt-position.ts";

export type { AgentDeps } from "@/engine/queue/runtime/turn/types.ts";

export class Agent {
  private mainInbox: { sessionId: string; unregister: () => void } | null = null;
  private readonly unregisterHookRunner: () => void;
  // Side-store injections waiting in the queue; the store hears once how they left it.
  private persistedInjectionsQueued = 0;
  readonly injections = makeQueue({
    delivered: () => this.closePersistedInjections("delivered"),
    withdrawn: () => this.closePersistedInjections("withdrawn"),
  });
  readonly sessionAllowedToolPatterns = new Set<string>();
  cancelled = false;
  currentTurnId: string | null = null;
  currentPromptPosition?: PromptPosition;
  activeAbortController: AbortController | null = null;
  readonly activeToolAbortControllers = new Set<AbortController>();
  pendingUserInputDrainer: (() => Promise<DrainedQueuedMessage[]>) | null = null;
  compactState: CompactState = {
    rapidRefillBreakerOpen: false,
    rapidRefillCount: 0,
    consecutiveCompactFailures: 0,
    turnsSinceLast: Number.POSITIVE_INFINITY,
    lastAutoCompactAttemptTurnId: null,
  };

  constructor(readonly deps: AgentDeps) {
    for (const directory of deps.config.permissions?.additionalDirectories ?? []) {
      const canonical = canonicalizeWorkingDirectory(directory, deps.session.cwd);
      if (canonical === null) continue;
      deps.session.additionalWorkingDirectories.add(canonical);
      fireDirectoryAddedHooksInBackground(deps.config, {
        directory: canonical,
        source: "settings",
        sessionId: deps.session.id,
        cwd: deps.session.cwd,
      });
    }
    for (const directory of readCliWorkingDirectories(deps.session.cwd)) {
      deps.session.additionalWorkingDirectories.add(directory);
      fireDirectoryAddedHooksInBackground(deps.config, {
        directory,
        source: "cli_arg",
        sessionId: deps.session.id,
        cwd: deps.session.cwd,
      });
    }
    this.rebindSessionIdentity();
    this.unregisterHookRunner = registerAgentHookRunner(
      deps.session.id,
      async ({ entry, prompt, timeoutMs }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        try {
          const result = await dispatchSubagent(
            {
              subagentType: "general-purpose",
              description: "Evaluate hook condition",
              prompt: `${prompt}\n\nReturn only a JSON object with an ok boolean and an optional reason string.`,
              ...(entry.model !== undefined ? { modelOverride: entry.model } : {}),
            },
            { ...makeRequestContext(deps), abortSignal: controller.signal },
          );
          if (result.isError) return { ok: true };
          return agentHookVerdict(result.structured ?? result.output) ?? { ok: true };
        } finally {
          clearTimeout(timer);
        }
      },
    );
  }

  rebindSessionIdentity(): void {
    const sessionId = this.deps.session.id;
    this.mainInbox?.unregister();
    this.mainInbox = { sessionId, unregister: registerMainInbox(sessionId, this.deps.session) };
  }

  dispose(): void {
    this.cancel();
    this.mainInbox?.unregister();
    this.mainInbox = null;
    this.unregisterHookRunner();
  }

  pushInjection(text: string): void {
    this.injections.push(text);
    this.persistedInjectionsQueued += 1;
    appendRecord(this.deps.session, {
      type: "injection_queued",
      ts: nowIso(),
      text,
      source: "system",
    }).catch(() => {});
  }

  pushInjectionInMemoryOnly(text: string): void {
    this.injections.push(text);
  }

  /** Queues again a persisted injection a resumed or rewound conversation still owes. */
  restorePersistedInjection(text: string): void {
    this.injections.push(text);
    this.persistedInjectionsQueued += 1;
  }

  /**
   * Empties the queue for a conversation about to rebuild it from its records. The
   * side store already accounts for what it hands back, so nothing is recorded.
   */
  discardInjections(): void {
    this.persistedInjectionsQueued = 0;
    this.injections.clear();
  }

  private closePersistedInjections(kind: SystemInjectionClosing): void {
    if (this.persistedInjectionsQueued === 0) return;
    this.persistedInjectionsQueued = 0;
    closeSystemInjections(this.deps.session, kind).catch(() => {});
  }

  setPendingUserInputDrainer(fn: (() => Promise<DrainedQueuedMessage[]>) | null): void {
    this.pendingUserInputDrainer = fn;
  }

  resetSessionScopedPermissions(): void {
    this.sessionAllowedToolPatterns.clear();
  }

  resetMicrocompactState(): void {
    this.compactState = {
      rapidRefillBreakerOpen: false,
      rapidRefillCount: 0,
      consecutiveCompactFailures: 0,
      turnsSinceLast: Number.POSITIVE_INFINITY,
      lastAutoCompactAttemptTurnId: null,
    };
    clearLastUsage();
  }

  updateConfig(config: UserConfig): void {
    this.deps.config = config;
  }

  cancel(): void {
    this.cancelled = true;
    this.activeAbortController?.abort("user-cancel");
    for (const controller of this.activeToolAbortControllers) {
      controller.abort("user-cancel");
    }
  }

  forceCompact(opts?: ForceCompactOptions): Promise<ForceCompactResult> {
    return forceCompactImpl(this.compactDeps(), opts);
  }

  async *runTurn(
    userInput: string | ContentBlock[],
    directive?: TurnDirective,
  ): AsyncIterable<AgentEvent> {
    yield* runTurnImpl(this as TurnLoopHost, userInput, directive);
  }

  private compactDeps(): CompactOrchestrationDeps {
    return {
      agentDeps: this.deps,
      state: this.compactState,
      turnId: this.currentTurnId,
      activeAbortController: () => this.activeAbortController,
      setActiveAbortController: (ctrl) => {
        this.activeAbortController = ctrl;
      },
      injections: this.injections,
      makeCtx: () =>
        makeRequestContext(this.deps, this.currentTurnId ?? undefined, this.currentPromptPosition),
    };
  }
}

function agentHookVerdict(value: unknown): { ok: boolean; reason?: string } | null {
  let parsed = value;
  if (typeof value === "string") {
    const match = value.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.ok !== "boolean") return null;
  return {
    ok: record.ok,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
  };
}

export {
  buildPostCompactRehydration,
  collectImageBlocks,
} from "@/engine/session/compact/rehydration.ts";
export { estimateTokens } from "@/engine/session/compact/token-count.ts";
