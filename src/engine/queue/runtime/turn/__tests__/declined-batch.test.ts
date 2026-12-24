import { afterEach, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  scriptedProvider,
  turnEvents,
  turnHost,
} from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { TOOL_RESULT_INTERRUPTED } from "@/engine/queue/runtime/interruption-text.ts";
import {
  USER_REJECTED_TOOL_RESULT,
  USER_REJECTED_WITH_FEEDBACK_PREFIX,
} from "@/engine/queue/runtime/rejection-text.ts";
import { type DispatchEntry, settleDispatch } from "@/engine/queue/runtime/turn/dispatch-settle.ts";
import { runTurn } from "@/engine/queue/runtime/turn/loop.ts";
import type { TurnLoopHost } from "@/engine/queue/runtime/turn/types.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import * as registry from "@/engine/tools/registry.ts";
import {
  answer as answerPermission,
  clear as clearPermissionQueue,
  type PendingPermission,
  subscribe as subscribePermission,
} from "@/kernel/channels/permission.ts";
import { AsyncStream } from "@/kernel/std/stream/async.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { AgentEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock, ToolCall, ToolResult } from "@/kernel/std/types/message.ts";

/** A read-only call that runs without a prompt and holds until it is told to finish. */
const HELD_READ = "FixtureHeldRead";
/** A read-only call that runs without a prompt and answers at once. */
const QUICK_READ = "FixtureQuickRead";

beforeAll(() => {
  registerAllBuiltins();
  registerAllProviders();
});

afterEach(() => {
  clearPermissionQueue();
  emitQueue._resetForTests();
});

/** A folder for one turn: the project it runs in and a file outside it. */
function workspace(): { root: string; cwd: string; outside: string } {
  const root = mkdtempSync(join(tmpdir(), "declined-batch-"));
  const cwd = join(root, "project");
  const outside = join(root, "outside");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(cwd, "inside.txt"), "<inside>\n");
  writeFileSync(join(outside, "outside.txt"), "<outside>\n");
  return { root, cwd, outside };
}

/** A shell call that creates `file` in `cwd`, so nothing lands outside the test's folder. */
function touch(id: string, cwd: string, file: string): ToolCall {
  return { id, name: "Bash", input: { command: `touch ${JSON.stringify(join(cwd, file))}` } };
}

/** One response that makes `calls`, then an answer if the turn goes on. */
function responseWith(calls: readonly ToolCall[]): ProviderEvent[] {
  return [
    ...calls.map((call) => ({ kind: "tool_call_complete" as const, ...call })),
    { kind: "message_stop", stop_reason: "tool_calls" },
  ];
}

/** Answers each prompt as `decide` says, naming the call it was asked for. */
function answerPrompts(
  decide: (pending: PendingPermission) => { decision: "allow" | "deny"; feedback?: string },
): { asked: string[]; stop: () => void } {
  const asked: string[] = [];
  const stop = subscribePermission((queue) => {
    for (const pending of queue) {
      if (asked.includes(pending.id)) continue;
      asked.push(pending.id);
      const { decision, feedback } = decide(pending);
      answerPermission(pending.id, {
        decision,
        updates: [],
        ...(feedback !== undefined ? { feedback } : {}),
      });
    }
  });
  return { asked, stop };
}

/** The results of the last batch the model was sent, in the order it reads them. */
function lastResults(host: TurnLoopHost): Array<[string, unknown, boolean]> {
  const batch = host.deps.session.messages.findLast(
    (message) =>
      message.role === "user" && message.content.some((block) => block.type === "tool_result"),
  );
  return (batch?.content ?? []).flatMap((block: ContentBlock) =>
    block.type === "tool_result"
      ? [[block.tool_use_id, block.content, block.is_error === true] as [string, unknown, boolean]]
      : [],
  );
}

/** Runs one turn on `script` in `cwd` and returns its events and how many requests it sent. */
async function runScripted(
  cwd: string,
  script: Parameters<typeof scriptedProvider>[0],
  host = turnHost("declined-batch", { cwd }),
): Promise<{ host: TurnLoopHost; events: AgentEvent[]; requests: () => number }> {
  const previous = providers.get("xai");
  const fake = scriptedProvider(script);
  providers.register(fake.provider);
  try {
    const events = await turnEvents(host, "<request>");
    return { host, events, requests: fake.calls };
  } finally {
    providers.register(previous);
  }
}

describe("a response whose call the user declines at its prompt", () => {
  it("returns the decline for the call queued behind it, in the same batch and call order", async () => {
    const { root, cwd } = workspace();
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const prompts = answerPrompts(() => ({ decision: "deny" }));
    try {
      const { host, events, requests } = await runScripted(cwd, [
        responseWith([touch("first", cwd, "a.txt"), touch("second", cwd, "b.txt")]),
      ]);

      expect(lastResults(host)).toEqual([
        ["first", USER_REJECTED_TOOL_RESULT, true],
        ["second", USER_REJECTED_TOOL_RESULT, true],
      ]);
      expect(prompts.asked).toHaveLength(1);
      expect(requests()).toBe(1);
      expect(existsSync(join(cwd, "b.txt"))).toBe(false);
      expect(events.filter((event) => event.kind === "tool_dispatch_start")).toHaveLength(1);
      expect(events.find((event) => event.kind === "tool_dispatch_skipped")).toMatchObject({
        id: "second",
        name: "Bash",
        input: { command: `touch ${JSON.stringify(join(cwd, "b.txt"))}` },
        content: USER_REJECTED_TOOL_RESULT,
      });
      expect(emitQueue.peek()).toEqual([]);
    } finally {
      prompts.stop();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("keeps a call that already ran and declines the one after the declined call", async () => {
    const { root, cwd } = workspace();
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const prompts = answerPrompts((pending) => ({
      decision: pending.toolCallId === "first" ? "allow" : "deny",
    }));
    try {
      const { host } = await runScripted(cwd, [
        responseWith([
          touch("first", cwd, "a.txt"),
          touch("second", cwd, "b.txt"),
          touch("third", cwd, "c.txt"),
        ]),
      ]);

      const [first, ...rest] = lastResults(host);
      expect(first?.[0]).toBe("first");
      expect(first?.[2]).toBe(false);
      expect(JSON.stringify(first?.[1])).not.toContain(USER_REJECTED_TOOL_RESULT);
      expect(rest).toEqual([
        ["second", USER_REJECTED_TOOL_RESULT, true],
        ["third", USER_REJECTED_TOOL_RESULT, true],
      ]);
      expect(existsSync(join(cwd, "a.txt"))).toBe(true);
      expect(existsSync(join(cwd, "c.txt"))).toBe(false);
      expect(prompts.asked).toHaveLength(2);
    } finally {
      prompts.stop();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("declines the unfinished calls of a group of reads running together, and keeps a finished one", async () => {
    const { root, cwd, outside } = workspace();
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const quickDone = Promise.withResolvers<void>();
    let heldAborted = false;
    registry.register({
      schema: { name: QUICK_READ, description: "Answer", inputSchema: { type: "object" } },
      isConcurrencySafe: true,
      isPermissionFree: () => true,
      run: async (call) => {
        quickDone.resolve();
        return { tool_use_id: call.id, content: "<quick read>" };
      },
    });
    registry.register({
      schema: { name: HELD_READ, description: "Hold", inputSchema: { type: "object" } },
      isConcurrencySafe: true,
      isPermissionFree: () => true,
      run: (call, ctx) =>
        new Promise((resolve) => {
          ctx.abortSignal?.addEventListener("abort", () => {
            heldAborted = true;
            resolve({ tool_use_id: call.id, content: "<held read>" });
          });
        }),
    });
    // The user answers once the quick read has its result.
    const asked: string[] = [];
    const stopAnswering = subscribePermission((queue) => {
      for (const pending of queue) {
        if (asked.includes(pending.id)) continue;
        asked.push(pending.id);
        void quickDone.promise
          .then(() => new Promise((resolve) => setTimeout(resolve, 0)))
          .then(() => answerPermission(pending.id, { decision: "deny", updates: [] }));
      }
    });
    try {
      const { host } = await runScripted(cwd, [
        responseWith([
          { id: "quick", name: QUICK_READ, input: {} },
          { id: "outside", name: "Read", input: { file_path: join(outside, "outside.txt") } },
          { id: "held", name: HELD_READ, input: {} },
        ]),
      ]);

      expect(lastResults(host)).toEqual([
        ["quick", "<quick read>", false],
        ["outside", USER_REJECTED_TOOL_RESULT, true],
        ["held", USER_REJECTED_TOOL_RESULT, true],
      ]);
      expect(heldAborted).toBe(true);
      expect(asked).toHaveLength(1);
    } finally {
      stopAnswering();
      registry.unregister(QUICK_READ);
      registry.unregister(HELD_READ);
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("gives only the declined call the user's directions and runs the calls behind it, and goes on", async () => {
    const { root, cwd } = workspace();
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const prompts = answerPrompts((pending) =>
      pending.toolCallId === "first"
        ? { decision: "deny", feedback: "<directions>" }
        : { decision: "allow" },
    );
    try {
      const { host, requests } = await runScripted(cwd, [
        responseWith([touch("first", cwd, "a.txt"), touch("second", cwd, "b.txt")]),
        "<answer>",
      ]);

      const [first, second] = lastResults(host);
      expect(first).toEqual(["first", `${USER_REJECTED_WITH_FEEDBACK_PREFIX}<directions>`, true]);
      expect(second?.[0]).toBe("second");
      expect(second?.[2]).toBe(false);
      expect(existsSync(join(cwd, "a.txt"))).toBe(false);
      expect(existsSync(join(cwd, "b.txt"))).toBe(true);
      expect(prompts.asked).toHaveLength(2);
      expect(requests()).toBe(2);
    } finally {
      prompts.stop();
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });

  it("lets a call running beside the call declined with directions finish with its own result", async () => {
    const { root, cwd, outside } = workspace();
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const heldStarted = Promise.withResolvers<void>();
    const declined = Promise.withResolvers<void>();
    let heldAborted = false;
    registry.register({
      schema: { name: HELD_READ, description: "Hold", inputSchema: { type: "object" } },
      isConcurrencySafe: true,
      isPermissionFree: () => true,
      run: async (call, ctx) => {
        ctx.abortSignal?.addEventListener("abort", () => {
          heldAborted = true;
        });
        heldStarted.resolve();
        await declined.promise;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return { tool_use_id: call.id, content: "<held read>" };
      },
    });
    // The user answers once the held read is running, and it finishes after the answer.
    const asked: string[] = [];
    const stopAnswering = subscribePermission((queue) => {
      for (const pending of queue) {
        if (asked.includes(pending.id)) continue;
        asked.push(pending.id);
        void heldStarted.promise.then(() => {
          answerPermission(pending.id, {
            decision: "deny",
            updates: [],
            feedback: "<directions>",
          });
          declined.resolve();
        });
      }
    });
    try {
      const { host, requests } = await runScripted(cwd, [
        responseWith([
          { id: "held", name: HELD_READ, input: {} },
          { id: "outside", name: "Read", input: { file_path: join(outside, "outside.txt") } },
        ]),
        "<answer>",
      ]);

      expect(lastResults(host)).toEqual([
        ["held", "<held read>", false],
        ["outside", `${USER_REJECTED_WITH_FEEDBACK_PREFIX}<directions>`, true],
      ]);
      expect(heldAborted).toBe(false);
      expect(asked).toHaveLength(1);
      expect(requests()).toBe(2);
    } finally {
      stopAnswering();
      registry.unregister(HELD_READ);
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });
});

describe("a response the user stops with Esc while a call waits at its prompt", () => {
  it("still returns an interruption for every call of the response", async () => {
    const { root, cwd } = workspace();
    const previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    const previous = providers.get("xai");
    const fake = scriptedProvider([
      responseWith([touch("first", cwd, "a.txt"), touch("second", cwd, "b.txt")]),
    ]);
    providers.register(fake.provider);
    const host = turnHost("declined-batch-esc", { cwd });
    // Esc while the first prompt is open: the turn and its calls are stopped,
    // which closes the prompt without an answer from the user.
    const stopAtPrompt = subscribePermission((queue) => {
      if (queue.length === 0) return;
      host.cancelled = true;
      host.activeAbortController?.abort("user-cancel");
      for (const controller of host.activeToolAbortControllers) controller.abort("user-cancel");
    });
    try {
      for await (const _event of runTurn(host, "<request>")) {
        // drained for its effect on the conversation
      }

      const results = host.deps.session.messages.flatMap((message) =>
        message.role === "user"
          ? message.content.flatMap((block) =>
              block.type === "tool_result" ? [[block.tool_use_id, block.content]] : [],
            )
          : [],
      );
      const drained = emitQueue
        .peek()
        .flatMap((item) =>
          item.payload.kind === "tool_result_interrupt"
            ? [[item.payload.toolUseId, item.payload.content]]
            : [],
        );
      expect([...results, ...drained]).toEqual([
        ["first", TOOL_RESULT_INTERRUPTED],
        ["second", TOOL_RESULT_INTERRUPTED],
      ]);
    } finally {
      stopAtPrompt();
      providers.register(previous);
      if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
      removeScratch(root);
    }
  });
});

describe("a shell call the decline stopped, moved to the background before it settles", () => {
  it("returns the decline, not a background placeholder for the stopped command", async () => {
    const dispatch = Promise.withResolvers<ToolResult>();
    const background = Promise.withResolvers<void>();
    const entry: DispatchEntry = {
      call: { id: "shell", name: "Bash", input: { command: "sleep 5" } },
      queue: new AsyncStream<AgentEvent>(),
      abortController: new AbortController(),
      isAgentTool: false,
      isBackgroundable: true,
      bgTaskId: undefined,
      flags: { backgrounded: false, dispatchDone: false, settled: false, started: true },
      backgroundPromise: background.promise,
      dispatchPromise: dispatch.promise,
      outcome: Promise.resolve({ kind: "failed", error: null }),
    };
    const settling = settleDispatch(turnHost("declined-shell"), entry, () => false);
    // The user declines another call of the response, which stops this one...
    entry.flags.skippedByDecline = true;
    entry.abortController.abort();
    // ...then presses ctrl+b while the stopped command is still exiting.
    entry.flags.backgrounded = true;
    background.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
    dispatch.resolve({ tool_use_id: "shell", content: "<killed>", is_error: true });

    expect(await settling).toEqual({
      kind: "completed",
      block: {
        type: "tool_result",
        tool_use_id: "shell",
        content: USER_REJECTED_TOOL_RESULT,
        is_error: true,
      },
    });
  });
});
