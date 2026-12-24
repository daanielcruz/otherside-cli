import type { TuiTurnObserverDeps } from "@/engine/queue/turn/tui-observer.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";

/** The deps that say which session and route a turn runs on; no stand-in can guess them. */
type TuiObserverIdentity = Pick<TuiTurnObserverDeps, "session" | "broker" | "turnState">;

/**
 * Observer deps that do nothing, so a test overrides only the ones it observes.
 * A dep added to the observer fails type-checking here, once, instead of in
 * every test that builds an observer.
 */
export function makeTuiObserverDeps(
  identity: TuiObserverIdentity,
  overrides: Partial<TuiTurnObserverDeps> = {},
): TuiTurnObserverDeps {
  return {
    startId: "m1",
    ...identity,
    recordProviderUsage: () => {},
    mergeContextUsageSnapshot: (previous) => previous,
    setStreamingText: () => {},
    setStreamingThinking: () => {},
    setStreamingCommittedLen: () => {},
    setStreamingId: () => {},
    setTranscript: () => {},
    getTranscriptEntries: () => [],
    transcriptBatch: makeMacrotaskBatch(),
    setProgressInputTokens: () => {},
    setProgressStartedAt: () => {},
    setCodexUsage: () => {},
    setMainTokenTotals: () => {},
    setMainLastContext: () => {},
    setContextWarningSuppressed: () => {},
    setAgentNested: () => {},
    setAgentBackgrounded: () => {},
    agentModelByCallIdRef: { current: new Map() },
    activeToolsRef: { current: 0 },
    forkActionRef: { current: new Map() },
    currentAgentCallIdRef: { current: null },
    forkToCallIdRef: { current: new Map() },
    turnHadVisibleOutputRef: { current: false },
    turnSeedRef: { current: 1 },
    endThinkingStatus: () => {},
    beginThinkingStatus: () => {},
    handleQuotaExhausted: () => {},
    reportTurnError: async () => {},
    agentBlockText: () => "",
    askAnswerEntry: () => null,
    silentToolNames: new Set<string>(),
    dispatch: () => {},
    setLiveOutputTokens: () => {},
    emitPushEvent: () => {},
    ...overrides,
  };
}
