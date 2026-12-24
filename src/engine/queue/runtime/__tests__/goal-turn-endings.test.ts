import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clear as clearBackgroundTasks,
  startShellTask,
} from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { _resetGoalInterruptionsForTesting } from "@/engine/queue/runtime/goal-after-turn.ts";
import { evaluateGoal } from "@/engine/queue/runtime/goal-evaluation.ts";
import { makeRequestContext } from "@/engine/queue/runtime/request-context.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { _resetGoalsForTesting, getActiveGoal, setActiveGoal } from "@/engine/queue/state.ts";
import { Read } from "@/engine/tools/builtins/read/read.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import * as toolRegistry from "@/engine/tools/registry.ts";
import { ImageCompressError } from "@/kernel/std/image-resize.ts";
import { setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { AgentEvent, DrainedQueuedMessage, ProviderEvent } from "@/kernel/std/types/events.ts";
import { scriptedProvider, turnEvents, turnHost } from "./turn-fixture.ts";

const SESSION_ID = "session-1";
const CONDITION = "all tests pass";

const rejected = (): ProviderHttpError =>
  new ProviderHttpError({
    provider: "xai",
    status: 413,
    body: '{"error":{"type":"request_too_large","message":"Request exceeds the maximum size"}}',
  });

/** The turn's events, also when the turn ends by throwing its failure. */
async function settledTurnEvents(host: TurnLoopHost, input = "continue"): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  try {
    for await (const event of runTurn(host, input)) events.push(event);
  } catch {
    // The failure itself is shown by the caller; the goal's reaction is what is checked.
  }
  return events;
}

function isMetVerdict(event: AgentEvent): event is Extract<AgentEvent, { kind: "goal_verdict" }> {
  return event.kind === "goal_verdict" && event.outcome === "met";
}

function noticeTexts(events: readonly AgentEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "turn_notice" ? [event.text] : []));
}

beforeEach(() => {
  registerAllProviders();
  setRuntimeKind("interactive");
  _resetGoalsForTesting();
  _resetGoalInterruptionsForTesting();
  emitQueue._resetForTests();
  setActiveGoal(SESSION_ID, CONDITION);
});

afterEach(() => {
  setRuntimeKind(null);
  _resetGoalsForTesting();
  _resetGoalInterruptionsForTesting();
  emitQueue._resetForTests();
  registerAllProviders();
});

describe("a goal check without a verdict", () => {
  test("ends the turn and schedules a retry instead of continuing", async () => {
    const fake = scriptedProvider(["Working on it.", "this is not a verdict"]);
    providers.register(fake.provider);

    const events = await turnEvents(turnHost(SESSION_ID));

    expect(fake.calls()).toBe(2);
    expect(events.some((event) => event.kind === "goal_continue")).toBe(false);
    expect(events.some((event) => event.kind === "error")).toBe(false);
    expect(noticeTexts(events)).toEqual([
      "Goal check failed · invalid_verdict",
      "Goal still active · the goal check could not complete · retrying in 1 min (1/3) · send a message to retry now",
    ]);
    expect(getActiveGoal(SESSION_ID)?.condition).toBe(CONDITION);
  });

  test("shows why the check failed as a warning row", async () => {
    const fake = scriptedProvider(["Working on it.", "this is not a verdict"]);
    providers.register(fake.provider);

    const events = await turnEvents(turnHost(SESSION_ID));

    expect(events).toContainEqual({
      kind: "turn_notice",
      text: "Goal check failed · invalid_verdict",
      level: "warning",
    });
  });

  test("does not count a check that reached no verdict", async () => {
    const fake = scriptedProvider(["Working on it.", "this is not a verdict"]);
    providers.register(fake.provider);

    await turnEvents(turnHost(SESSION_ID));

    expect(getActiveGoal(SESSION_ID)?.iterations).toBe(0);
  });

  test("retries the turn after the response kept hitting the output token limit", async () => {
    const limited: ProviderEvent[] = [
      { kind: "text_delta", text: "Incomplete result" },
      { kind: "message_stop", stop_reason: "length" },
    ];
    const fake = scriptedProvider([limited, limited, limited, limited]);
    providers.register(fake.provider);

    const events = await turnEvents(turnHost(SESSION_ID));

    expect(noticeTexts(events)).toEqual([
      "Goal still active · the response hit the output token limit · retrying in 1 min (1/3) · send a message to retry now",
    ]);
  });

  test("retries the turn after an image could not be sent", async () => {
    const fake = scriptedProvider([]);
    providers.register({
      ...fake.provider,
      translateRequest: () => {
        throw new ImageCompressError(9_000_000, 5_000_000);
      },
    });

    const events = await settledTurnEvents(turnHost(SESSION_ID));

    expect(noticeTexts(events)).toEqual([
      "Goal still active · an image could not be sent · retrying in 1 min (1/3) · send a message to retry now",
    ]);
  });

  test("times out into a pause when the check never answers", async () => {
    const silent: Provider = {
      ...providers.get("xai"),
      id: "xai",
      startStreamAttempt: (ctx) => ({
        events: (async function* () {
          await new Promise<void>((resolve) => {
            ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new Error("aborted");
        })(),
        abort: () => {},
      }),
    };
    providers.register(silent);
    const host = turnHost(SESSION_ID);
    const generator = evaluateGoal({
      session: host.deps.session,
      config: host.deps.config,
      ctx: makeRequestContext(host.deps),
      cancelled: () => false,
      timeoutMs: 20,
    });
    let result = await generator.next();
    while (result.done !== true) result = await generator.next();

    expect(result.value?.outcome).toBe("timed_out");
  });
});

describe("a Stop hook after it blocked the turn", () => {
  test("is told the stop hook is active, so it can let the turn end", async () => {
    _resetGoalsForTesting();
    const dir = mkdtempSync(join(tmpdir(), "stop-hook-active-"));
    const script = join(dir, "gate.ts");
    writeFileSync(
      script,
      "const input = await Bun.stdin.text();\nprocess.exit(input.includes('\"stop_hook_active\":true') ? 0 : 2);\n",
    );
    const fake = scriptedProvider(["First pass.", "Second pass."]);
    providers.register(fake.provider);
    const host = turnHost(SESSION_ID);
    host.deps.config = {
      ...host.deps.config,
      hooks: { stop: [{ type: "command", command: `"${process.execPath}" "${script}"` }] },
    } as never;
    try {
      await turnEvents(host);
      expect(fake.calls()).toBe(2);
    } finally {
      removeScratch(dir);
    }
  });

  test("ends the turn and pauses an active goal when a Stop hook returns continue:false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stop-hook-continue-false-"));
    const script = join(dir, "stop.ts");
    writeFileSync(script, "process.stdout.write(JSON.stringify({ continue: false }));\n");
    const fake = scriptedProvider(["First pass.", '{"ok":false,"reason":"still working"}']);
    providers.register(fake.provider);
    const host = turnHost(SESSION_ID);
    host.deps.config = {
      ...host.deps.config,
      hooks: { stop: [{ type: "command", command: `"${process.execPath}" "${script}"` }] },
    } as never;
    try {
      const events = await turnEvents(host);
      expect(fake.calls()).toBe(2);
      expect(events.some((event) => event.kind === "goal_continue")).toBe(false);
      // The unmet verdict's feedback joined the conversation with the verdict; the hook only ends the turn.
      expect(
        host.deps.session.messages.some((msg) =>
          JSON.stringify(msg).includes("Stop hook feedback"),
        ),
      ).toBe(true);
      expect(noticeTexts(events)).toEqual([
        "Goal paused · a hook ended the turn · send a message to continue",
      ]);
      expect(getActiveGoal(SESSION_ID)?.condition).toBe(CONDITION);
    } finally {
      removeScratch(dir);
    }
  });
});

describe("goal evaluation boundaries", () => {
  const met = '{"ok":true,"reason":"the requested work is complete"}';
  const unmet = '{"ok":false,"reason":"work remains"}';
  let root: string;
  let savedConfigDir: string | undefined;
  let savedCap: string | undefined;
  let savedRead: ToolHandler | undefined;
  let savedReadNamespace: toolRegistry.NamespaceLabel | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "goal-boundary-"));
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    savedCap = process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    savedRead = toolRegistry.get("Read");
    savedReadNamespace = toolRegistry.getNamespace("Read");
    toolRegistry.register(Read);
    clearBackgroundTasks();
  });

  afterEach(() => {
    clearBackgroundTasks();
    if (savedRead && savedReadNamespace)
      toolRegistry.registerWithNamespace(savedReadNamespace, savedRead);
    else if (savedRead) toolRegistry.register(savedRead);
    else toolRegistry.unregister("Read");
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedCap === undefined) delete process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP;
    else process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP = savedCap;
    removeScratch(root);
  });

  function hostInFixture(): TurnLoopHost {
    const host = turnHost(SESSION_ID);
    host.deps.session.cwd = root;
    return host;
  }

  function readRound(id: string): ProviderEvent[] {
    const file = join(root, "fixture.txt");
    writeFileSync(file, "verified fixture content\n");
    return [
      { kind: "tool_call_complete", id, name: "Read", input: { file_path: file } },
      { kind: "message_stop", stop_reason: "tool_calls" },
    ];
  }

  function recordStopHook(host: TurnLoopHost): string {
    const marker = join(root, "stop-fired");
    const script = join(root, "stop-hook.ts");
    writeFileSync(script, `await Bun.write(${JSON.stringify(marker)}, "fired");\n`);
    host.deps.config = {
      ...host.deps.config,
      hooks: {
        stop: [{ type: "command", matcher: "", command: `"${process.execPath}" "${script}"` }],
      },
    };
    return marker;
  }

  test.each([
    "empty",
    "thinking-only",
  ])("recovers %s replies before evaluating the goal", async (kind) => {
    const first: ProviderEvent[] = [{ kind: "message_stop", stop_reason: "stop" }];
    if (kind === "thinking-only") first.unshift({ kind: "thinking_delta", text: "Working." });
    const fake = scriptedProvider([first, "Visible result.", met]);
    providers.register(fake.provider);
    const events = await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(3);
    expect(events.filter((event) => event.kind === "goal_eval_start")).toHaveLength(1);
    expect(events.findIndex((event) => event.kind === "goal_eval_start")).toBeGreaterThan(
      events.findIndex((event) => event.kind === "silent_turn_end_recovery"),
    );
    expect(events.some(isMetVerdict)).toBe(true);
  });

  test("checks the stop condition after the one empty-reply recovery is spent", async () => {
    const fake = scriptedProvider(["", "", met]);
    providers.register(fake.provider);
    const events = await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(3);
    expect(events.filter((event) => event.kind === "silent_turn_end_recovery")).toHaveLength(1);
    expect(events.filter((event) => event.kind === "goal_eval_start")).toHaveLength(1);
    expect(events.some((event) => event.kind === "error")).toBe(false);
    expect(events.some(isMetVerdict)).toBe(true);
  });

  test("does not evaluate truncated output after recovery is exhausted", async () => {
    const limited: ProviderEvent[] = [
      { kind: "text_delta", text: "Incomplete result" },
      { kind: "message_stop", stop_reason: "length" },
    ];
    const fake = scriptedProvider([limited, limited, limited, limited, met]);
    providers.register(fake.provider);
    const host = hostInFixture();
    const marker = recordStopHook(host);
    const events = await turnEvents(host);
    expect(fake.calls()).toBe(4);
    expect(events.filter((event) => event.kind === "silent_turn_end_recovery")).toHaveLength(3);
    expect(events.some((event) => event.kind === "goal_eval_start")).toBe(false);
    expect(events.some((event) => event.kind === "error")).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(getActiveGoal(SESSION_ID)).toBeDefined();
  });

  test("evaluates once after all tool rounds finish", async () => {
    const fake = scriptedProvider([readRound("read-1"), readRound("read-2"), "Result.", met]);
    providers.register(fake.provider);
    const events = await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(4);
    const results = events.filter((event) => event.kind === "tool_dispatch_complete");
    expect(results).toHaveLength(2);
    expect(JSON.stringify(results)).toContain("verified fixture content");
    expect(events.filter((event) => event.kind === "goal_eval_start")).toHaveLength(1);
    expect(events.findIndex((event) => event.kind === "goal_eval_start")).toBeGreaterThan(
      events.findLastIndex((event) => event.kind === "tool_dispatch_complete"),
    );
  });

  test("counts one iteration per verdict, the met one included", async () => {
    const fake = scriptedProvider(["First.", unmet, "Second.", unmet, "Third.", met]);
    providers.register(fake.provider);
    const events = await turnEvents(hostInFixture());
    const iterations = events.flatMap((event) =>
      event.kind === "goal_continue" || isMetVerdict(event) ? [event.iteration] : [],
    );
    expect(iterations).toEqual([1, 2, 3]);
  });

  test("repeats only the start of a long condition once the feedback quoted it", async () => {
    const condition = `${"x".repeat(600)} done`;
    setActiveGoal(SESSION_ID, condition);
    const fake = scriptedProvider(["First.", unmet, "Second.", unmet, "Third.", met]);
    providers.register(fake.provider);
    const host = hostInFixture();
    await turnEvents(host);
    const feedback = host.deps.session.messages.flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === "text" && block.text.startsWith("Stop hook feedback") ? [block.text] : [],
      ),
    );
    expect(feedback).toEqual([
      `Stop hook feedback:\n[${condition}]: work remains`,
      `Stop hook feedback:\n[${"x".repeat(500)}… [+105 chars]]: work remains`,
    ]);
  });

  test("continues on an unmet verdict that gave no reason", async () => {
    const fake = scriptedProvider(["First.", '{"ok":false}', "Second.", met]);
    providers.register(fake.provider);
    const host = hostInFixture();
    const events = await turnEvents(host);
    expect(events.some(isMetVerdict)).toBe(true);
    expect(JSON.stringify(host.deps.session.messages)).toContain(
      `[${CONDITION}]: condition not satisfied`,
    );
  });

  test("resets consecutive stop blocks after a tool round", async () => {
    process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP = "1";
    const fake = scriptedProvider([
      "First check.",
      unmet,
      readRound("read-progress"),
      "Second check.",
      unmet,
      "Final result.",
      met,
    ]);
    providers.register(fake.provider);
    const events = await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(7);
    expect(events.filter((event) => event.kind === "goal_continue")).toHaveLength(2);
    expect(events.some(isMetVerdict)).toBe(true);
    expect(noticeTexts(events).some((text) => text.includes("consecutive times"))).toBe(false);
  });

  test("checks whether the turn can stop with user input still queued, leaving it for the next turn", async () => {
    const fake = scriptedProvider(["First answer.", met]);
    providers.register(fake.provider);
    let asked = 0;
    const host: TurnLoopHost = {
      ...hostInFixture(),
      pendingUserInputDrainer: async () => {
        asked += 1;
        return [
          { text: "Include this update", blocks: [{ type: "text", text: "Include this update" }] },
        ];
      },
    };
    const events = await turnEvents(host);
    expect(fake.calls()).toBe(2);
    expect(asked).toBe(0);
    expect(events.some((event) => event.kind === "queued_input_drained")).toBe(false);
    expect(events.some(isMetVerdict)).toBe(true);
  });

  test("handles a mid-stream completion before evaluating the goal", async () => {
    const fake = scriptedProvider(["Initial response.", "Completion handled.", met, met]);
    providers.register({
      ...fake.provider,
      startStreamAttempt: (ctx, body) => {
        const attempt = fake.provider.startStreamAttempt(ctx, body);
        if (fake.calls() === 1) {
          emitQueue.emitForCompletion({
            class: "deferred_output",
            ownerId: undefined,
            isSubagentOwned: false,
            payload: {
              kind: "task_notification_xml",
              text: "<task-notification>Fixture completion</task-notification>",
              summary: "Fixture completion",
            },
            replayKey: "goal-boundary:completion",
          });
        }
        return attempt;
      },
    });
    const events = await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(3);
    expect(events.filter((event) => event.kind === "goal_eval_start")).toHaveLength(1);
    expect(events.findIndex((event) => event.kind === "goal_eval_start")).toBeGreaterThan(
      events.findIndex(
        (event) => event.kind === "text_delta" && event.text === "Completion handled.",
      ),
    );
  });

  test.each([
    "met",
    "unmet",
  ])("delivers a completion arriving during a %s verdict to the next model call", async (outcome) => {
    const script =
      outcome === "met"
        ? ["Initial answer.", met, "Updated answer."]
        : ["Initial answer.", unmet, "Updated answer.", met];
    const fake = scriptedProvider(script);
    const requests: string[] = [];
    providers.register({
      ...fake.provider,
      startStreamAttempt: (ctx, body) => {
        const attempt = fake.provider.startStreamAttempt(ctx, body);
        requests.push(JSON.stringify(body));
        if (fake.calls() === 2) {
          emitQueue.emitForCompletion({
            class: "deferred_output",
            ownerId: undefined,
            isSubagentOwned: false,
            payload: {
              kind: "task_notification_xml",
              text: "<task-notification>Fresh steering</task-notification>",
              summary: "Fresh steering",
            },
            replayKey: "goal-boundary:late-completion",
          });
        }
        return attempt;
      },
    });
    await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(script.length);
    expect(requests[2]).toContain("Fresh steering");
    expect(emitQueue.peek({ class: "deferred_output" })).toHaveLength(0);
  });

  test.each([
    "met",
    "unmet",
  ])("leaves user input typed during a %s verdict queued", async (outcome) => {
    const script =
      outcome === "met"
        ? ["Initial answer.", met]
        : ["Initial answer.", unmet, "Updated answer.", met];
    const fake = scriptedProvider(script);
    const queued: DrainedQueuedMessage[] = [];
    const requests: string[] = [];
    providers.register({
      ...fake.provider,
      startStreamAttempt: (ctx, body) => {
        const attempt = fake.provider.startStreamAttempt(ctx, body);
        requests.push(JSON.stringify(body));
        if (fake.calls() === 2) {
          queued.push({
            text: "Fresh steering",
            blocks: [{ type: "text", text: "Fresh steering" }],
          });
        }
        return attempt;
      },
    });
    const host: TurnLoopHost = {
      ...hostInFixture(),
      pendingUserInputDrainer: async () => queued.splice(0),
    };
    await turnEvents(host);
    expect(fake.calls()).toBe(script.length);
    expect(requests.some((request) => request.includes("Fresh steering"))).toBe(false);
    expect(queued.map((message) => message.text)).toEqual(["Fresh steering"]);
  });

  test.each([
    "allow",
    "block",
  ])("does not absorb user input queued during a Stop hook that returns %s", async (outcome) => {
    _resetGoalsForTesting();
    const script =
      outcome === "allow"
        ? ["Initial answer.", met]
        : ["Initial answer.", unmet, "Updated answer.", met];
    const fake = scriptedProvider(script);
    const queued: DrainedQueuedMessage[] = [];
    const requests: string[] = [];
    providers.register({
      ...fake.provider,
      startStreamAttempt: (ctx, body) => {
        const attempt = fake.provider.startStreamAttempt(ctx, body);
        requests.push(JSON.stringify(body));
        if (fake.calls() === 2)
          queued.push({ text: "During Stop", blocks: [{ type: "text", text: "During Stop" }] });
        return attempt;
      },
    });
    const host: TurnLoopHost = {
      ...hostInFixture(),
      pendingUserInputDrainer: async () => queued.splice(0),
    };
    host.deps.config = {
      ...host.deps.config,
      hooks: { stop: [{ type: "prompt", matcher: "", prompt: "Is the work complete?" }] },
    };
    await turnEvents(host);
    expect(fake.calls()).toBe(script.length);
    expect(requests.every((request) => !request.includes("During Stop"))).toBe(true);
    expect(queued.map((message) => message.text)).toEqual(["During Stop"]);
  });

  test("keeps counting stop blocks while user input waits in the queue", async () => {
    process.env.OTHERSIDE_STOP_HOOK_BLOCK_CAP = "1";
    const fake = scriptedProvider(["First answer.", unmet, "Partial update.", unmet]);
    const queued: DrainedQueuedMessage[] = [];
    providers.register({
      ...fake.provider,
      startStreamAttempt: (ctx, body) => {
        const attempt = fake.provider.startStreamAttempt(ctx, body);
        if (fake.calls() === 3)
          queued.push({
            text: "Fresh steering",
            blocks: [{ type: "text", text: "Fresh steering" }],
          });
        return attempt;
      },
    });
    const host: TurnLoopHost = {
      ...hostInFixture(),
      pendingUserInputDrainer: async () => queued.splice(0),
    };
    const events = await turnEvents(host);
    expect(fake.calls()).toBe(4);
    expect(noticeTexts(events).some((text) => text.includes("consecutive times"))).toBe(true);
    expect(queued).toHaveLength(1);
  });

  test("renews the output recovery allowance after a completed tool round", async () => {
    const limited: ProviderEvent[] = [
      { kind: "text_delta", text: "Partial result" },
      { kind: "message_stop", stop_reason: "length" },
    ];
    const fake = scriptedProvider([
      limited,
      limited,
      limited,
      readRound("read-after-continuation"),
      limited,
      "Final result.",
      met,
    ]);
    providers.register(fake.provider);
    const events = await turnEvents(hostInFixture());
    expect(fake.calls()).toBe(7);
    expect(events.filter((event) => event.kind === "silent_turn_end_recovery")).toHaveLength(4);
    expect(events.filter((event) => event.kind === "goal_eval_start")).toHaveLength(1);
    expect(events.some(isMetVerdict)).toBe(true);
  });

  test("does not run Stop hooks when the provider emitted an error", async () => {
    const fake = scriptedProvider([
      [
        { kind: "error", error: "request failed" },
        { kind: "message_stop", stop_reason: "stop" },
      ],
    ]);
    providers.register(fake.provider);
    const host = hostInFixture();
    const marker = recordStopHook(host);
    const events = await turnEvents(host);
    expect(fake.calls()).toBe(1);
    expect(existsSync(marker)).toBe(false);
    expect(events.some((event) => event.kind === "goal_eval_start")).toBe(false);
  });

  test("runs other Stop hooks while a background task defers only the goal", async () => {
    startShellTask({
      shellId: "pending-shell",
      command: "fixture",
      parentToolCallId: "shell-call",
      sessionId: SESSION_ID,
    });
    const fake = scriptedProvider(["Waiting for the background task."]);
    providers.register(fake.provider);
    const host = hostInFixture();
    const marker = recordStopHook(host);
    const events = await turnEvents(host);
    expect(fake.calls()).toBe(1);
    expect(existsSync(marker)).toBe(true);
    expect(getActiveGoal(SESSION_ID)?.deferral).toBeDefined();
    expect(events.some((event) => event.kind === "goal_eval_start")).toBe(false);
  });
});

describe("a request the provider rejects", () => {
  test("pauses the goal once, and again only after the user writes", async () => {
    providers.register(scriptedProvider([rejected(), rejected(), rejected(), rejected()]).provider);
    const host = turnHost(SESSION_ID);
    const PAUSED =
      "Goal paused · the API rejected the last request · send a message to continue, or run /goal clear";

    expect(noticeTexts(await settledTurnEvents(host))).toEqual([PAUSED]);
    // A turn the session starts on its own is not the user writing.
    expect(noticeTexts(await settledTurnEvents(host, ""))).toEqual([]);
    expect(noticeTexts(await settledTurnEvents(host, "try again"))).toEqual([PAUSED]);
    expect(getActiveGoal(SESSION_ID)?.condition).toBe(CONDITION);
  });
});
