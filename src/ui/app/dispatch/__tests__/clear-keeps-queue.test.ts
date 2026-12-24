import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { createClearTranscript } from "@/engine/session/clear-transcript.ts";
import { appendRecord, loadSessionForResume, Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { createAutoClearDispatch } from "@/kernel/std/state/auto-clear-dispatch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { createPasteStore } from "@/store/paste-store/index.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { handleSlashRef, runSubmittedTurnRef } from "@/store/turn-run/index.ts";
import { nextTranscriptId } from "@/store/turn-tracking/index.ts";
import { createRequestBackgroundResume } from "@/ui/app/dispatch/background-resume.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import { createApplySlashResult } from "@/ui/app/dispatch/slash-result.ts";
import { createRunSubmittedTurn } from "@/ui/app/dispatch/submitted-turn.ts";
import type { DispatchLoopDeps } from "@/ui/app/dispatch/types.ts";
import { readFixtureScreening } from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";
import { makeSessionDeps } from "./dispatch-deps-fixture.ts";

const OLD_SESSION_ID = "conversation-before-the-clear";
const BEFORE_CLEAR = "fixture prompt queued before the clear";
const AFTER_CLEAR = "fixture prompt queued after the clear";

/** One request the model read, and the conversation it read it in. */
interface ModelRequest {
  sessionId: string;
  texts: string[];
}

beforeAll(() => registerAllProviders());

let root: string;
const savedEnv = {
  configDir: process.env.OTHERSIDE_CONFIG_DIR,
  scratchpadDir: process.env.OTHERSIDE_SCRATCHPAD_DIR,
};
const savedRefs = {
  runSubmittedTurn: runSubmittedTurnRef.current,
  handleSlash: handleSlashRef.current,
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "clear-keeps-queue-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_SCRATCHPAD_DIR = join(root, "scratchpad");
  sessionTitleActions.setAttempted(true);
});

// The clear installs its new paste store in the process-wide registry; leaving it there
// would hand later tests a store that numbers their images.
afterEach(() => {
  setActivePasteStore(null);
  runSubmittedTurnRef.current = savedRefs.runSubmittedTurn;
  handleSlashRef.current = savedRefs.handleSlash;
  queueActions.clear();
  sessionTitleActions.setAttempted(false);
  restoreEnv("OTHERSIDE_CONFIG_DIR", savedEnv.configDir);
  restoreEnv("OTHERSIDE_SCRATCHPAD_DIR", savedEnv.scratchpadDir);
  removeScratch(root);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/**
 * The real turn runner, promotion, background wake, slash handler and clear over a
 * real session writer; the model only records what it read. The wake fires only
 * when the test says so.
 */
function clearHarness() {
  const noop = (): void => {};
  const session = new Session(OLD_SESSION_ID, root);
  const guard = new TurnGuard();
  const deps = makeSessionDeps(session, guard);
  deps.agent.deps.session = session;
  deps.postTurnDrain = createPostTurnDrain(readFixtureScreening);
  deps.transcriptBatch = makeMacrotaskBatch();
  deps.pasteStoreRef = { current: createPasteStore(session.id) };
  let rows: DispatchLoopDeps["transcript"] = [];
  deps.setTranscript = (update) => {
    rows = typeof update === "function" ? update([...rows]) : update;
  };
  const requests: ModelRequest[] = [];
  deps.agent.runTurn = async function* (blocks) {
    if (typeof blocks === "string") throw new Error("Expected content blocks");
    const texts = blocks.flatMap((block) => (block.type === "text" ? [block.text] : []));
    requests.push({ sessionId: session.id, texts });
    yield { kind: "turn_start", turn: 1 };
  };
  deps.agent.cancel = noop;
  deps.agent.rebindSessionIdentity = noop;
  deps.agent.resetMicrocompactState = noop;
  deps.agent.resetSessionScopedPermissions = noop;
  deps.clearTranscript = createClearTranscript({
    session,
    broker: deps.broker,
    agent: deps.agent,
    sessionTitle: { setTitle: noop, setAttempted: noop, reset: noop },
    createPasteStore,
    setTranscript: deps.setTranscript,
    setStreamingId: noop,
    setStreamingText: noop,
    setStreamingThinking: noop,
    setStreamingCommittedLen: noop,
    setBusy: noop,
    setProgressStartedAt: noop,
    setProgressInputTokens: noop,
    setLiveOutputTokens: noop,
    setMainLastContext: noop,
    dispatch: noop,
    transcriptBatch: deps.transcriptBatch,
    resetRenderSurface: noop,
    runSessionFinalizers: noop,
    abortAllForkControllers: noop,
    runningRef: { current: false },
    turnGuard: guard,
    skillAbortRef: { current: null },
    currentAgentCallIdRef: { current: null },
    generatorActiveRef: { current: false },
    compactTerminalRef: { current: false },
    pasteStoreRef: deps.pasteStoreRef,
  });
  deps.applySlashResult = createApplySlashResult({
    runSkill: async () => {},
    runningRef: { current: false },
    applyPendingChange: noop,
    nextTranscriptId,
    setTranscript: deps.setTranscript,
    agent: deps.agent,
    runSubmittedTurnRef,
    transcriptBatch: deps.transcriptBatch,
    session,
    broker: deps.broker,
    afterTurn: (work) => work(),
  });
  let pendingWake: (() => void) | null = null;
  const requestBackgroundResume = createRequestBackgroundResume({
    ...deps,
    getBgTasksOpen: () => false,
    autoResumeDispatch: createAutoClearDispatch({
      holdMs: 0,
      scheduler: (callback) => {
        pendingWake = callback;
        return () => {};
      },
    }),
  });
  const handleSlash = createHandleSlash(deps, requestBackgroundResume);
  handleSlashRef.current = handleSlash;
  const run = createRunSubmittedTurn(deps, { handleSlash, requestBackgroundResume });
  runSubmittedTurnRef.current = run;
  const promote = createPromoteContinuation({
    readScreening: readFixtureScreening,
    session,
    currentConfig: () => DEFAULT_CONFIG,
    setTranscript: deps.setTranscript,
    showDismissibleError: deps.showDismissibleError,
    turnGuard: guard,
    handleSlash,
    runSubmittedTurn: run,
    requestBackgroundResume,
  });
  return {
    session,
    guard,
    requests,
    promote,
    userRows: () => rows.flatMap((row) => (row.kind === "user" ? [row.text] : [])),
    /** Fires the armed wake, as its hold running out would. */
    fireWake: (): void => {
      const wake = pendingWake;
      pendingWake = null;
      wake?.();
    },
  };
}

/** Queues entries the way the prompt does: a queue entry and its durable queued record. */
function queueEntries(session: Session, texts: readonly string[]): void {
  texts.forEach((text, index) => {
    const id = `queued-${index}`;
    queueActions.push({ id, text, expanded: text });
    void appendRecord(session, {
      type: "injection_queued",
      ts: "2026-01-01T00:00:00Z",
      source: "user",
      text,
      queueId: id,
    });
  });
}

async function until(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error("the condition never held");
}

async function userMessagesOf(sessionId: string): Promise<string[]> {
  await enqueueWrite(sessionPathForCwd(root, sessionId), async () => {});
  const loaded = await loadSessionForResume(sessionId, root);
  return loaded.records.flatMap((record) =>
    record.type === "user_message" ? [record.content] : [],
  );
}

describe("a /clear queued between prompts", () => {
  it("sends the prompt queued behind it as the first message of the new conversation", async () => {
    const harness = clearHarness();
    queueEntries(harness.session, [BEFORE_CLEAR, "/clear", AFTER_CLEAR]);

    expect(await harness.promote(createPostTurnDrain(readFixtureScreening)())).toBe(true);
    await until(() => harness.userRows().includes("/clear"));
    expect(getQueueMessages().map((entry) => entry.text)).toEqual([AFTER_CLEAR]);
    harness.fireWake();
    await until(() => harness.requests.length === 2 && !harness.guard.active);

    const newSessionId = harness.session.id;
    expect(newSessionId).not.toBe(OLD_SESSION_ID);
    expect(harness.requests).toEqual([
      { sessionId: OLD_SESSION_ID, texts: [BEFORE_CLEAR] },
      { sessionId: newSessionId, texts: [AFTER_CLEAR] },
    ]);
    expect(getQueueMessages()).toEqual([]);
    expect(harness.userRows()).toEqual(["/clear", AFTER_CLEAR]);
    expect(await userMessagesOf(OLD_SESSION_ID)).toEqual([BEFORE_CLEAR]);
    expect(await userMessagesOf(newSessionId)).toEqual([AFTER_CLEAR]);
  });
});
