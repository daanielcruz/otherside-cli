import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildResumedSession } from "@/boot/startup-session.ts";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import {
  defaultEffortForModel,
  defaultModelForProvider,
  effortLevelsForModel,
  findModel,
} from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { appendRecord, loadSessionForResume, Session } from "@/engine/session/index.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSystemInjectionsForSession } from "@/engine/session/system-injection-store.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { getTrackedCwd, setTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { runPrintMode } from "@/modes/print/index.ts";
import type { PrintRuntime } from "@/modes/print/types.ts";
import { Broker } from "@/store/app-store/broker.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { readFixtureScreening } from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";

const SESSION_ID = "print-resume-queued-input";
/** A catalog model, so the print run knows its context window. */
const MODEL = "claude-sonnet-5-5";
const QUEUED_TEXT = "fixture input queued before the session closed";
const SYSTEM_TEXT = "fixture system reminder owed to the next turn";
const ANSWER = "fixture answer";

let root: string;
let broker: Broker;
/** Resume points the tracked working directory at the session's, which the test removes. */
let savedCwd: string;
const savedEnv = {
  configDir: process.env.OTHERSIDE_CONFIG_DIR,
  scratchpadDir: process.env.OTHERSIDE_SCRATCHPAD_DIR,
};
registerAllProviders();
const anthropic = providers.get("anthropic");
/** Every request body the provider received, in order. */
let requestBodies: string[] = [];

beforeEach(() => {
  savedCwd = getTrackedCwd();
  root = mkdtempSync(join(tmpdir(), "print-resume-queued-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_SCRATCHPAD_DIR = join(root, "scratchpad");
  broker = new Broker(
    {
      provider: "anthropic",
      model: MODEL,
      effort: "high",
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    },
    { findModel, effortLevelsForModel, defaultEffortForModel, defaultModelForProvider },
  );
  requestBodies = [];
  providers.register({
    ...anthropic,
    startStreamAttempt: (_ctx, body) => {
      requestBodies.push(JSON.stringify(body));
      return {
        events: (async function* () {
          yield { kind: "message_start" as const, id: `fixture-answer-${requestBodies.length}` };
          yield { kind: "text_delta" as const, text: ANSWER };
          yield { kind: "message_stop" as const, stop_reason: "stop" as const };
        })(),
        abort: () => {},
      };
    },
  });
  emitQueue._resetForTests();
  clearBackgroundTasks();
});

afterEach(() => {
  providers.register(anthropic);
  broker.release();
  emitQueue._resetForTests();
  clearBackgroundTasks();
  restoreEnv("OTHERSIDE_CONFIG_DIR", savedEnv.configDir);
  restoreEnv("OTHERSIDE_SCRATCHPAD_DIR", savedEnv.scratchpadDir);
  setTrackedCwd(savedCwd);
  queueActions.clear();
  removeScratch(root);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** An interactive session that closed while input it queued was still undelivered. */
async function writeSessionWithUndeliveredInput(): Promise<void> {
  const session = new Session(SESSION_ID, root);
  await appendRecord(session, {
    type: "user_message",
    ts: "2026-01-01T00:00:00Z",
    content: "fixture earlier prompt",
    submissionId: "earlier-input",
  });
  await appendRecord(session, {
    type: "injection_queued",
    ts: "2026-01-01T00:00:01Z",
    source: "user",
    text: QUEUED_TEXT,
    queueId: "queued-before-exit",
  });
  await appendRecord(session, {
    type: "assistant_message",
    ts: "2026-01-01T00:00:02Z",
    content: "fixture earlier answer",
  });
  await appendRecord(session, {
    type: "injection_queued",
    ts: "2026-01-01T00:00:03Z",
    source: "system",
    text: SYSTEM_TEXT,
  });
  await settledWrites();
}

/** The session and agent a run starts from when it resumes the session as its file now reads. */
async function resumedSession(run: { isPrint: boolean; reducedView?: boolean }) {
  const loaded = await loadSessionForResume(SESSION_ID, root);
  return buildResumedSession({
    effectiveResumeId: SESSION_ID,
    resumeRecords: loaded.records,
    resumeRecordsArePartial: run.reducedView ?? loaded.recordsArePartial,
    resumeModelRecords: loaded.modelRecords,
    resumeUsageRecords: loaded.usageRecords,
    chainHead: loaded.chainHead,
    resumeCwd: loaded.cwd,
    ...(loaded.preservedImageLedger
      ? { resumePreservedImageLedger: loaded.preservedImageLedger }
      : {}),
    isResume: true,
    broker,
    cfg: { ...DEFAULT_CONFIG, memoryRecall: false },
    isPrint: run.isPrint,
  });
}

function settledWrites(): Promise<void> {
  return enqueueWrite(sessionPathForCwd(root, SESSION_ID), async () => {});
}

/** Resolves once the system injection log records how the queued injection left. */
async function untilSystemInjectionClosed(): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const log = loadSystemInjectionsForSession(SESSION_ID, root);
    if (log.some((event) => event.kind === "delivered")) return;
    await Bun.sleep(5);
  }
  throw new Error("the system injection was never recorded as delivered");
}

/** `--print --resume`: the session is rebuilt from its records, then the prompt runs. */
async function resumeInPrint(prompt: string): Promise<number> {
  const { session, agent } = await resumedSession({ isPrint: true });
  const runtime: PrintRuntime = {
    sessionId: session.id,
    cwd: session.cwd,
    route: { provider: "anthropic", model: MODEL },
    permissionMode: "default",
    verbose: false,
    contextWindow: 200_000,
    pricing: null,
    maxTurns: null,
    toolNames: [],
    slashCommands: [],
    agentNames: [],
    skillNames: [],
    mcpServers: [],
    version: "0.0.0-test",
  };
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    return await runPrintMode(agent, prompt, "text", runtime);
  } finally {
    process.stdout.write = write;
    await settledWrites();
  }
}

function requestsCarrying(text: string): number {
  return requestBodies.filter((body) => body.includes(text)).length;
}

describe("resuming a session that closed with input still queued", () => {
  it("sends none of it from print runs, which replay the system's owed injection once", async () => {
    await writeSessionWithUndeliveredInput();

    expect(await resumeInPrint("fixture first print prompt")).toBe(0);
    await untilSystemInjectionClosed();
    expect(await resumeInPrint("fixture second print prompt")).toBe(0);

    expect(requestsCarrying(QUEUED_TEXT)).toBe(0);
    expect(requestBodies.map((body) => body.includes(SYSTEM_TEXT))).toEqual([true, false]);
  });

  for (const view of ["full", "reduced"] as const) {
    it(`queues none of it for an interactive resume of the ${view} view`, async () => {
      await writeSessionWithUndeliveredInput();

      const { agent } = await resumedSession({ isPrint: false, reducedView: view === "reduced" });

      expect(agent.injections.peek()).toEqual([SYSTEM_TEXT]);
      expect((await agent.pendingUserInputDrainer?.()) ?? []).toEqual([]);
      expect(getQueueMessages()).toEqual([]);
      expect(createPostTurnDrain(readFixtureScreening)().nextText).toBeNull();
      expect(requestBodies).toEqual([]);
    });
  }
});
