import type { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import type { Session } from "@/engine/session/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";

// Everything past the guard check is unreachable when claim() fails, so the rest
// of DispatchLoopDeps only needs to satisfy the type — none of it is exercised.
export function makeDeps(turnGuard: TurnGuard, flushDeferredPersistence: () => Promise<void>) {
  return {
    session: { id: "s1", cwd: "/fixture-workspace", records: [] },
    broker: { read: () => ({}) },
    agent: {
      deps: { config: {} },
      injections: { peek: () => [] },
      setPendingUserInputDrainer: () => {},
    },
    transcript: [],
    mainLastContext: {},
    turnGuard,
    turnLifecycle: { beginTurn: () => {}, endTurn: () => {} },
    recordProviderUsage: () => {},
    pendingInputDrainer: () => [],
    postTurnDrain: () => ({ nextText: null }),
    agentBlockText: () => "",
    setAgentNested: () => {},
    setAgentBackgrounded: () => {},
    beginThinkingStatus: () => {},
    endThinkingStatus: () => {},
    resetThinkingStatus: () => {},
    setTranscript: () => {},
    setStreamingId: () => {},
    setStreamingText: () => {},
    setStreamingThinking: () => {},
    setStreamingCommittedLen: () => {},
    setCodexUsage: () => {},
    setMainTokenTotals: () => {},
    setMainLastContext: () => {},
    setProgressInputTokens: () => {},
    setProgressStartedAt: () => {},
    setContextWarningSuppressed: () => {},
    setConfigInitialTab: () => {},
    setLoginInitialProvider: () => {},
    showDismissibleError: () => {},
    handleQuotaExhausted: () => {},
    showUnsupportedImageInput: () => {},
    flushDeferredPersistence,
    clearExitPending: () => {},
    promptHistoryIndexRef: { current: null },
    pasteStoreRef: { current: { get: () => undefined } },
  } as unknown as DispatchLoopDeps;
}

/** Deps for a turn runner that writes to a real session on a fixed route. */
export function makeSessionDeps(session: Session, guard: TurnGuard): DispatchLoopDeps {
  const deps = makeDeps(guard, async () => {});
  deps.session = session;
  deps.broker.read = () => ({
    provider: "anthropic",
    model: "claude-sonnet-5",
    effort: "high",
    permissionMode: "default",
    fastMode: false,
    multiProvider: false,
  });
  deps.agent.deps.config = DEFAULT_CONFIG;
  deps.agent.deps.session = session;
  deps.agent.deps.broker = deps.broker;
  return deps;
}
