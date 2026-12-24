import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { TurnGuard } from "@/engine/queue/runtime/turn/guard.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import { Session } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { resetShellSnapshotForTests } from "@/kernel/storage/shell-snapshot.ts";
import { getQueueMessages, queueActions } from "@/store/queue-store/index.ts";
import { sessionTitleActions } from "@/store/session-title/index.ts";
import { createPromoteContinuation } from "@/ui/app/dispatch/promote-continuation.ts";
import type { PromptHookGate } from "@/ui/app/dispatch/prompt-hook-gate.ts";
import { createSubmitPrompt } from "@/ui/app/dispatch/submit-prompt.ts";
import { createRunSubmittedTurn } from "@/ui/app/dispatch/submitted-turn.ts";
import { readFixtureScreening } from "@/ui/app/drain/__tests__/active-delivery-fixture.ts";
import { createPostTurnDrain } from "@/ui/app/drain/post-turn.ts";
import { makeSessionDeps } from "./dispatch-deps-fixture.ts";

const DETACHED_INPUT = "<bash-input>& printf detached-fixture</bash-input>";

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

beforeAll(() => registerAllProviders());

describe("shell input typed with !&", () => {
  const provider = providers.get("anthropic");
  let root = "";
  let savedConfigDir: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "detached-shell-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    // A title request would reach the same provider as the turns under test.
    sessionTitleActions.setAttempted(true);
  });

  afterEach(() => {
    providers.register(provider);
    queueActions.clear();
    sessionTitleActions.setAttempted(false);
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    resetShellSnapshotForTests();
    removeScratch(root);
  });

  function setup() {
    const session = new Session("detached-shell", root);
    const guard = new TurnGuard();
    const deps = makeSessionDeps(session, guard);
    const settled: number[] = [];
    deps.onTurnSettled = (generation) => settled.push(generation);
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
    let wakes = 0;
    const requestBackgroundResume = (): void => {
      wakes += 1;
    };
    const run = createRunSubmittedTurn(deps, { handleSlash: () => false, requestBackgroundResume });
    const passThroughHook: PromptHookGate = async (_text, submit) => {
      await submit([]);
      return true;
    };
    const submitPrompt = createSubmitPrompt({
      turnGuard: guard,
      promptHookGate: passThroughHook,
      runSubmittedTurn: run,
      handleSlash: () => false,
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
      handleSlash: () => false,
      runSubmittedTurn: run,
      requestBackgroundResume,
      promptHookGate: passThroughHook,
    });
    const submit = (text: string): Promise<void> =>
      submitPrompt({ text, enqueue: () => queueActions.push({ id: text, text, expanded: text }) });
    return {
      session,
      guard,
      requests,
      settled,
      submit,
      promote,
      rows: () => rows,
      wakes: () => wakes,
    };
  }

  it("starts no reply and hands the command to the next prompt once", async () => {
    const { session, guard, requests, settled, submit, rows, wakes } = setup();

    await submit("!& printf detached-fixture");

    expect(requests).toHaveLength(0);
    expect(guard.active).toBe(false);
    expect(settled).toEqual([guard.generation]);
    expect(wakes()).toBe(1);
    expect(rows().map((row) => [row.kind, row.text])).toEqual([
      ["bash_input", "& printf detached-fixture"],
    ]);
    expect(rows()[0]?.resultMeta).toMatchObject({ kind: "bash", exit_code: 0 });
    const userRecords = session.records.filter((record) => record.type === "user_message");
    expect(userRecords.map((record) => record.isMeta)).toEqual([true, true]);
    expect(userRecords[0]?.content).toStartWith("<local-command-caveat>");
    expect(userRecords[1]?.content).toStartWith(DETACHED_INPUT);
    expect(userRecords[1]?.content).toContain("Started in the background (pid ");

    await submit("what did it start?");
    await submit("and now?");

    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(occurrences(request, DETACHED_INPUT)).toBe(1);
      expect(occurrences(request, "<local-command-caveat>")).toBe(1);
    }
    expect(requests[0]?.indexOf(DETACHED_INPUT)).toBeLessThan(
      requests[0]?.indexOf("what did it start?") ?? -1,
    );
  });

  it("starts no reply when it leaves the queue, and releases what queued behind it", async () => {
    const { session, guard, requests, promote, rows, wakes } = setup();
    queueActions.push({
      id: "detached",
      text: "!& printf detached-fixture",
      expanded: "!& printf detached-fixture",
      blocks: [{ type: "text", text: "!& printf detached-fixture" }],
    });
    queueActions.push({ id: "after", text: "after", expanded: "after" });

    await promote(createPostTurnDrain(readFixtureScreening)());

    expect(requests).toHaveLength(0);
    expect(guard.active).toBe(false);
    expect(getQueueMessages().map((entry) => entry.id)).toEqual(["after"]);
    expect(wakes()).toBe(1);
    expect(rows().map((row) => row.kind)).toEqual(["bash_input"]);
    expect(session.records.map((record) => record.type)).toEqual([
      "injection_dequeued",
      "user_message",
      "user_message",
    ]);

    await promote(createPostTurnDrain(readFixtureScreening)());

    expect(requests).toHaveLength(1);
    expect(occurrences(requests[0] ?? "", DETACHED_INPUT)).toBe(1);
  });

  it("still starts a reply for shell input typed with !", async () => {
    const { requests, settled, submit, rows } = setup();

    await submit("! printf attached-fixture");

    expect(requests).toHaveLength(1);
    expect(settled).toHaveLength(1);
    expect(requests[0]).toContain("<bash-stdout>attached-fixture</bash-stdout>");
    expect(rows()[0]?.kind).toBe("bash_input");
  });
});
