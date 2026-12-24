import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyIncomingEvent } from "@/backend/app/session/sync/rails/incoming.ts";
import type { SlashResult } from "@/commands/index.ts";
import { resetRuntimeModelsForTests } from "@/engine/model/catalog.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import { Session } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { makeMacrotaskBatch } from "@/kernel/std/perf/macrotask-batch.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";
import { appStore } from "@/store/app-store/index.ts";
import { overlayStack, overlayStore } from "@/store/overlay-stack/index.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import type { PromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import { createHandleSlash } from "@/ui/app/dispatch/slash.ts";
import { createApplySlashResult } from "@/ui/app/dispatch/slash-result.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import { createRunSubmittedTurn } from "@/ui/app/dispatch/submitted-turn.ts";
import { readFixtureScreening } from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";
import { createQueueHelpers } from "@/ui/app/drain/queue.ts";
import {
  queueRemoteMessage,
  routeIncomingMessage,
} from "@/ui/app/remote/string-view-remote-sync.ts";
import { makeSessionDeps } from "./dispatch-deps-fixture.ts";

// A detached command is not awaited; this is how long it gets to leave its mark.
const DETACHED_SETTLE_MS = 300;

beforeAll(() => registerAllProviders());

describe("input from a paired device", () => {
  const provider = providers.get("anthropic");
  let root = "";
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "paired-shell-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    // A title request would reach the same provider as the turns under test.
    sessionTitleActions.setAttempted(true);
  });

  afterEach(() => {
    providers.register(provider);
    resetRuntimeModelsForTests();
    queueActions.clear();
    while (overlayStore.getState().openStack.length > 0) overlayStack.closeTop();
    sessionTitleActions.setAttempted(false);
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    resetShellSnapshotForTests();
    removeScratch(root);
  });

  function setup() {
    const session = new Session("paired-shell", root);
    const guard = new TurnGuard();
    const deps = makeSessionDeps(session, guard);
    deps.agent.deps.session = session;
    deps.postTurnDrain = createPostTurnDrain(readFixtureScreening);
    const host = turnHost(session.id, { cwd: root });
    host.deps.session = session;
    host.deps.broker = deps.broker;
    host.deps.config = { ...DEFAULT_CONFIG, memoryRecall: false };
    deps.agent.runTurn = (blocks, keyword) => runTurn(host, blocks, keyword);
    const requests: string[] = [];
    providers.register({
      ...provider,
      startStreamAttempt: (_ctx, body) => {
        requests.push(JSON.stringify(body));
        return {
          events: (async function* () {
            yield { kind: "message_start" as const, id: `reply-${requests.length}` };
            yield { kind: "text_delta" as const, text: "fixture reply" };
            yield { kind: "message_stop" as const, stop_reason: "stop" as const };
          })(),
          abort: () => {},
        };
      },
    });
    let rows: readonly TranscriptEntry[] = [];
    deps.setTranscript = (update) => {
      rows = typeof update === "function" ? update(rows) : [...update];
    };
    const requestBackgroundResume = (): void => {};
    const btwQuestions: string[] = [];
    deps.enterBtwMode = (question) => btwQuestions.push(question);
    const applied: string[] = [];
    const results: SlashResult[] = [];
    let commandApplied: (text: string) => void = () => {};
    let transcriptIds = 0;
    const applySlashResult = createApplySlashResult({
      runSkill: async () => {},
      runningRef: { current: false },
      applyPendingChange: () => {},
      nextTranscriptId: (prefix) => `${prefix}_${++transcriptIds}`,
      setTranscript: deps.setTranscript,
      agent: deps.agent,
      runSubmittedTurnRef: { current: async () => {} },
      transcriptBatch: makeMacrotaskBatch(),
      session,
      broker: deps.broker,
      afterTurn: (work) => work(),
    });
    deps.applySlashResult = async (result, text) => {
      applied.push(text);
      results.push(result);
      await applySlashResult(result, text);
      commandApplied(text);
    };
    /** Resolves with the next command whose result is applied. */
    const nextCommand = (): Promise<string> =>
      new Promise((resolve) => {
        commandApplied = resolve;
      });
    const handleSlash = createHandleSlash(deps, requestBackgroundResume);
    const run = createRunSubmittedTurn(deps, { handleSlash, requestBackgroundResume });
    const passThroughHook: PromptHookGate = async (_text, submit) => {
      await submit([]);
      return true;
    };
    const submitPrompt = createSubmitPrompt({
      turnGuard: guard,
      promptHookGate: passThroughHook,
      runSubmittedTurn: run,
      handleSlash,
      requestBackgroundResume,
      showDismissibleError: deps.showDismissibleError,
    });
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
      promptHookGate: passThroughHook,
    });
    const { pushQueued } = createQueueHelpers({
      pasteStoreRef: deps.pasteStoreRef,
      session,
      broker: deps.broker,
      compactTerminalRef: { current: false },
      currentConfig: () => DEFAULT_CONFIG,
    });
    // The paired device's event, handed over the way the remote sync hands it.
    const receive = (
      eventType: "user_message" | "queued_input",
      text: string,
      isTurnLive: boolean,
    ): Promise<void> => {
      let routed: Promise<void> = Promise.resolve();
      const route = {
        isTurnLive,
        queue: (message: Parameters<typeof queueRemoteMessage>[1]) =>
          queueRemoteMessage(session, message),
        submit: submitPrompt,
      };
      applyIncomingEvent({
        eventType,
        parsed: { text },
        session,
        broker: deps.broker,
        onIncomingMessage: (incomingText, blocks, payload) => {
          routed = routeIncomingMessage(
            { text: incomingText, ...(blocks ? { blocks } : {}), payload },
            route,
          );
        },
        onQueuedMessage: (incomingText, blocks, payload) =>
          queueRemoteMessage(session, {
            text: incomingText,
            ...(blocks ? { blocks } : {}),
            payload,
          }),
      });
      return routed;
    };
    const typeLocally = (text: string): Promise<void> =>
      submitPrompt({ text, enqueue: () => pushQueued(text) });
    const endTurn = (): Promise<boolean> => promote(createPostTurnDrain(readFixtureScreening)());
    return {
      requests,
      receive,
      typeLocally,
      pushQueued,
      endTurn,
      rows: () => rows,
      session,
      handleSlash,
      btwQuestions,
      applied,
      results,
      nextCommand,
    };
  }

  const marker = (name: string): string => join(root, name).replaceAll("\\", "/");

  describe("a ! line", () => {
    it("reaches the model as its text when the session is idle", async () => {
      const { requests, receive, rows } = setup();
      const command = `!touch ${marker("idle")}`;

      await receive("user_message", command, false);

      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain(command);
      expect(requests[0]).not.toContain("<bash-input>");
      expect(rows()[0]?.kind).toBe("user");
      expect(existsSync(marker("idle"))).toBe(false);
    });

    it("reaches the model as its text after waiting behind a running turn", async () => {
      const { requests, receive, endTurn, rows } = setup();
      const command = `!touch ${marker("busy")}`;

      await receive("user_message", command, true);
      expect(getQueueMessages().map((entry) => entry.origin)).toEqual(["paired-device"]);
      await endTurn();

      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain(command);
      expect(requests[0]).not.toContain("<bash-input>");
      expect(rows()[0]?.kind).toBe("user");
      expect(existsSync(marker("busy"))).toBe(false);
    });

    it("starts nothing in the background when it asks to detach", async () => {
      const { requests, receive, endTurn } = setup();
      const idle = `!& touch ${marker("detached-idle")}`;
      const queued = `!& touch ${marker("detached-queued")}`;

      await receive("user_message", idle, false);
      await receive("queued_input", queued, false);
      await endTurn();
      await Bun.sleep(DETACHED_SETTLE_MS);

      expect(requests).toHaveLength(2);
      expect(requests[0]).toContain(idle);
      expect(requests[1]).toContain(queued);
      expect(existsSync(marker("detached-idle"))).toBe(false);
      expect(existsSync(marker("detached-queued"))).toBe(false);
    });

    it("still runs when the same line is typed here, idle or queued", async () => {
      const { requests, typeLocally, pushQueued, endTurn } = setup();

      await typeLocally(`!touch ${marker("typed-idle")}`);
      pushQueued(`!touch ${marker("typed-queued")}`);
      await endTurn();

      expect(existsSync(marker("typed-idle"))).toBe(true);
      expect(existsSync(marker("typed-queued"))).toBe(true);
      expect(requests).toHaveLength(2);
      for (const request of requests) expect(request).toContain("<bash-input>touch ");
    });
  });

  describe("a / line", () => {
    it("runs as the command when the session is idle", async () => {
      const { requests, receive, nextCommand, btwQuestions } = setup();
      const command = "/btw what changed in the fixture";
      const ran = nextCommand();

      await receive("user_message", command, false);

      expect(await ran).toBe(command);
      expect(btwQuestions).toEqual(["what changed in the fixture"]);
      expect(requests).toHaveLength(0);
    });

    it("runs as the command after waiting behind a running turn", async () => {
      const { requests, receive, endTurn, nextCommand, btwQuestions } = setup();
      const command = "/btw what changed in the fixture";
      const ran = nextCommand();

      await receive("user_message", command, true);
      expect(getQueueMessages().map((entry) => entry.origin)).toEqual(["paired-device"]);
      await endTurn();

      expect(await ran).toBe(command);
      expect(btwQuestions).toEqual(["what changed in the fixture"]);
      expect(getQueueMessages()).toHaveLength(0);
      expect(requests).toHaveLength(0);
    });

    it("opens no panel here, idle or queued, and leaves a row the app shows", async () => {
      const { receive, endTurn, nextCommand, rows, session } = setup();
      const refusal = "/config opens a panel on the computer; it can't be opened from the phone";

      const idle = nextCommand();
      await receive("user_message", "/config", false);
      await idle;
      const queued = nextCommand();
      await receive("user_message", "/config details", true);
      await endTurn();
      await queued;

      expect(overlayStore.getState().openStack).toHaveLength(0);
      expect(
        rows()
          .filter((row) => row.kind === "system")
          .map((row) => row.text),
      ).toEqual([refusal, refusal]);
      const recorded = JSON.stringify(session.records);
      expect(
        recorded.split(`<local-command-stdout>${refusal}</local-command-stdout>`),
      ).toHaveLength(3);
    });

    it("opens no panel here when only its bare form opens one, and runs it with arguments", async () => {
      const { receive, nextCommand, results, rows } = setup();

      for (const command of ["/model", "/goal", "/plugins", "/plugin install demo@market"]) {
        const ran = nextCommand();
        await receive("user_message", command, false);
        await ran;
      }
      const withArguments = nextCommand();
      await receive("user_message", "/model claude-sonnet-5", false);
      await withArguments;

      expect(overlayStore.getState().openStack).toHaveLength(0);
      expect(results.map((result) => result.feedback?.split(" ")[0])).toEqual([
        "/model",
        "/goal",
        "/plugins",
        "/plugins",
        "Kept",
      ]);
      expect(rows().filter((row) => row.kind === "system")).toHaveLength(4);
      const { ephemeralCurrent, ephemeralQueue } = appStore.getState().rightRegion;
      expect([ephemeralCurrent, ...ephemeralQueue]).toEqual([null]);
    });

    it("still opens its panel when typed here, idle or queued", async () => {
      const { handleSlash, pushQueued, endTurn, nextCommand } = setup();

      const idle = nextCommand();
      handleSlash("/config");
      await idle;
      const queued = nextCommand();
      pushQueued("/model");
      await endTurn();
      await queued;

      expect(overlayStore.getState().openStack.map((overlay) => overlay.name)).toEqual([
        "config",
        "model",
      ]);
    });

    it("reaches the model as its text when it starts with a path, idle or queued", async () => {
      const { requests, receive, endTurn, applied } = setup();
      const idle = "/Users/x/file.ts explain this";
      const queued = "/Users/x/file.ts explain that";

      await receive("user_message", idle, false);
      await receive("user_message", queued, true);
      await endTurn();

      expect(applied).toHaveLength(0);
      expect(requests).toHaveLength(2);
      expect(requests[0]).toContain(idle);
      expect(requests[1]).toContain(queued);
    });
  });
});
