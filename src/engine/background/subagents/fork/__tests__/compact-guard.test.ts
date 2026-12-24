import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import {
  clearForkLifecyclesForTests,
  registerRunningFork,
  resumeForkWithMessage,
} from "@/engine/background/subagents/lifecycle.ts";
import { STRUCTURED_OUTPUT_FORCING_INSTRUCTION } from "@/engine/background/subagents/structured-output.ts";
import {
  clear as clearBackgroundTasks,
  completeTaskForRun,
  startTask,
  taskRunRef,
} from "@/engine/background/tasks/background.ts";
import { registerProviderConfig, unregisterProviderConfig } from "@/engine/contract/registry.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { registerRuntimeModel, resetRuntimeModelsForTests } from "@/engine/model/catalog.ts";
import { MODELS as ANTHROPIC_MODELS } from "@/engine/providers/anthropic/config.ts";
import * as providers from "@/engine/providers/registry.ts";
import { contextRoomFor } from "@/engine/queue/runtime/compact/support.ts";
import { RAPID_REFILL_FAILURE_TEXT } from "@/engine/session/compact/index.ts";
import { loadSubagentTranscript } from "@/engine/session/transcript/subagent-transcript.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import {
  clearReadStateForScope,
  MAIN_SCOPE,
  readSetContains,
  readSetInsert,
} from "@/engine/tools/builtins/read/state.ts";
import {
  clearAssembledTurn,
  type ProviderToolDeclaration,
  setAssembledTurn,
} from "@/engine/translator/index.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import { VOICE_CALL_COMPACT_SUMMARY_NOTICE } from "@/harness/routines/compact/index.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { DrainedQueuedMessage, ForkEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message, MessageUsageSnapshot } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext, ToolOutputArchive } from "@/kernel/std/types/request.ts";
import {
  compactFork,
  isForkOverBlockingLimit,
  maybeCompactFork,
  maybeMicroCompactFork,
} from "../compact.ts";
import { FORK_PROMPT_TOO_LONG_MESSAGE } from "../constants.ts";
import type { SidechainRecord } from "../types.ts";

// A response long enough to skip both the "too short to return" reprompt and
// (for turn 0) the blocking-limit guard when it isn't the thing under test.
const LONG_TURN_TEXT =
  "The subagent kept working across multiple turns and will report full findings once every step of the assigned task has been completed successfully.";

const ISOLATED_ENV_KEYS = [
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_DISABLE_COMPACT",
  "OTHERSIDE_DISABLE_AUTO_COMPACT",
] as const;

let isolatedEnvBackup: Record<string, string | undefined> = {};
let isolatedConfigDir = "";
const registeredScriptedProviders: ProviderId[] = [];

function removeRegisteredScriptedProviders(): void {
  for (const id of registeredScriptedProviders.splice(0)) {
    providers.removeOverride(id);
  }
}

function resetIsolatedCompactConfig(): void {
  rmSync(join(isolatedConfigDir, "settings.json"), { force: true });
  delete process.env.OTHERSIDE_DISABLE_COMPACT;
  delete process.env.OTHERSIDE_DISABLE_AUTO_COMPACT;
}

function isolateCompactConfig(): void {
  isolatedEnvBackup = {};
  for (const key of ISOLATED_ENV_KEYS) isolatedEnvBackup[key] = process.env[key];
  isolatedConfigDir = mkdtempSync(join(tmpdir(), "fork-compact-cfg-"));
  process.env.OTHERSIDE_CONFIG_DIR = isolatedConfigDir;
  delete process.env.OTHERSIDE_DISABLE_COMPACT;
  delete process.env.OTHERSIDE_DISABLE_AUTO_COMPACT;
}

function restoreCompactConfig(): void {
  for (const key of ISOLATED_ENV_KEYS) {
    const prev = isolatedEnvBackup[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  if (isolatedConfigDir) {
    removeScratch(isolatedConfigDir);
    isolatedConfigDir = "";
  }
}

interface Capture {
  isCompaction: boolean;
  messageCount: number;
  messages: Message[];
  tools: ProviderToolDeclaration[];
}

interface ScriptedProviderHooks {
  onCompose?: (harness: unknown, history: Message[]) => Message[];
  onCompactionSucceeded?: (ctx: RequestContext) => void;
}

function makeCtx(providerId: ProviderId, model: string, cwd: string): RequestContext {
  return {
    provider: providerId,
    model,
    effort: null,
    permissionMode: "default",
    sessionId: `fork-compact-guard-${crypto.randomUUID()}`,
    cwd,
  };
}

// One scripted provider call: the events it streams, or the error it fails with.
type ScriptedCall = ProviderEvent[] | Error;

// Every provider call (a real turn request or a compaction summarization
// request) goes through translateRequest/startStreamAttempt in strict call
// order, so a single scripted queue drives both.
function registerScriptedProvider(
  providerId: ProviderId,
  eventsByCall: ScriptedCall[],
  captures: Capture[],
  hooks?: ScriptedProviderHooks,
): void {
  let callIndex = 0;
  const provider = {
    id: providerId,
    promptAdapter: () => ({}),
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    composeMessages: (harness: unknown, history: Message[]) =>
      hooks?.onCompose ? hooks.onCompose(harness, history) : history,
    translateRequest: (
      _ctx: RequestContext,
      messages: Message[],
      tools: ProviderToolDeclaration[],
    ) => {
      // Compaction is detected by the folded compact directive text, not by
      // disableThinking (the summary request now keeps the conversation envelope).
      const isCompaction = messages.some((m) =>
        m.content.some(
          (b) =>
            b.type === "text" &&
            (b.text.includes("create a detailed summary of the conversation so far") ||
              b.text.includes("REMINDER: Do NOT call any tools")),
        ),
      );
      captures.push({ isCompaction, messageCount: messages.length, messages, tools });
      return {};
    },
    startStreamAttempt: () => {
      const call = eventsByCall[callIndex] ?? [];
      callIndex += 1;
      return {
        events: (async function* () {
          if (call instanceof Error) throw call;
          for (const event of call) yield event;
        })(),
        abort: () => {},
      };
    },
    recoverableError: () => ({ kind: "fail", reason: "test" }),
    onCompactionSucceeded: hooks?.onCompactionSucceeded,
  } as unknown as Provider;
  registeredScriptedProviders.push(providerId);
  providers.register(provider);
}

// Summarization events with no text_delta leave the summary text empty, which
// summary.ts turns into a non-retryable EmptyCompactSummaryError -- exactly
// one provider call per failed attempt, no internal peel-and-retry loop.
const FAILED_COMPACT_CALL: ProviderEvent[] = [{ kind: "message_stop", stop_reason: "stop" }];

function successfulCompactCall(summary: string): ProviderEvent[] {
  return [
    { kind: "text_delta", text: summary },
    { kind: "message_stop", stop_reason: "stop" },
  ];
}

function successfulTurnCall(text: string): ProviderEvent[] {
  return [
    { kind: "text_delta", text },
    { kind: "message_stop", stop_reason: "stop" },
  ];
}

/**
 * Runs a fork on a fake clock: whenever the fork has gone as far as it can,
 * the clock moves to its next timer, such as the wait before a failed summary
 * is asked for again.
 */
async function onFakeClock<T>(run: () => Promise<T>): Promise<T> {
  jest.useFakeTimers();
  try {
    let settled = false;
    const outcome = run();
    const settle = (): void => {
      settled = true;
    };
    outcome.then(settle, settle);
    while (!settled) {
      for (let turn = 0; turn < 10 && !settled; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!settled && jest.getTimerCount() > 0) jest.advanceTimersToNextTimer();
    }
    return await outcome;
  } finally {
    jest.useRealTimers();
  }
}

function alwaysContinueDrainer(): () => DrainedQueuedMessage[] {
  return () => [{ text: "continue", blocks: [{ type: "text", text: "continue" }] }];
}

describe("fork compaction breaker and blocking-limit guard", () => {
  beforeEach(() => {
    isolateCompactConfig();
  });

  afterEach(() => {
    removeRegisteredScriptedProviders();
    restoreCompactConfig();
    resetRuntimeModelsForTests();
  });

  it("re-arms the compact-failure circuit after enough turns pass without a rapid refill", async () => {
    const providerId = `fork-circuit-rearm-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-circuit-rearm-model";
    // The effective-window threshold is crossed after each main turn while the
    // blocking limit stays far enough away to isolate circuit-breaker behavior.
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = mkdtempSync(join(tmpdir(), "fork-circuit-rearm-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        successfulTurnCall(LONG_TURN_TEXT), // turn 0 main
        FAILED_COMPACT_CALL, // turn 1 compact attempt 1
        FAILED_COMPACT_CALL, // turn 1 compact attempt 2 (outer retry)
        successfulTurnCall(LONG_TURN_TEXT), // turn 1 main
        FAILED_COMPACT_CALL, // turn 2 compact attempt 1
        FAILED_COMPACT_CALL, // turn 2 compact attempt 2
        successfulTurnCall(LONG_TURN_TEXT), // turn 2 main
        FAILED_COMPACT_CALL, // turn 3 compact attempt 1 -- 3rd failure, circuit opens
        FAILED_COMPACT_CALL, // turn 3 compact attempt 2
        successfulTurnCall(LONG_TURN_TEXT), // turn 3 main
        successfulCompactCall(
          "Detailed summary text captured for the re-armed compaction attempt.",
        ), // turn 4, re-armed
        successfulTurnCall(LONG_TURN_TEXT), // turn 4 main
      ],
      captures,
    );

    const result = await onFakeClock(() =>
      runForkLoopExternal({
        ctx: makeCtx(providerId, model, cwd),
        name: "Circuit Rearm Test",
        body: "Work across several turns.",
        allowSet: null,
        prompt: "Start the task.",
        agentId: "fork-circuit-rearm-agent",
        maxTurns: 5,
        pendingUserInputDrainer: alwaysContinueDrainer(),
      }),
    );

    expect(result.isError).toBe(false);
    const compactionCalls = captures.filter((c) => c.isCompaction);
    const mainCalls = captures.filter((c) => !c.isCompaction);
    // 3 failed attempts (2 calls each) + 1 re-armed successful attempt (1
    // call). A permanently-open circuit would stop at 6 (no 4th attempt).
    expect(compactionCalls.length).toBe(7);
    expect(mainCalls.length).toBe(5);
    // The turn-4 send used the freshly compacted (tiny) transcript.
    expect(mainCalls[4]?.messageCount).toBe(2);
  });

  it("trips the rapid-refill breaker terminally after 3 consecutive rapid refills", async () => {
    const providerId = `fork-rapid-refill-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-rapid-refill-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = mkdtempSync(join(tmpdir(), "fork-rapid-refill-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        successfulTurnCall(LONG_TURN_TEXT), // turn 0 main
        successfulCompactCall(
          "Compacted summary number one covering all progress made during turn zero.",
        ), // turn 1 compact (1st success)
        successfulTurnCall(LONG_TURN_TEXT), // turn 1 main
        successfulCompactCall(
          "Compacted summary number two covering all progress made during turn one.",
        ), // turn 2 compact (rapid refill #1)
        successfulTurnCall(LONG_TURN_TEXT), // turn 2 main
        successfulCompactCall(
          "Compacted summary number three covering all progress made during turn two.",
        ), // turn 3 compact (rapid refill #2)
        successfulTurnCall(LONG_TURN_TEXT), // turn 3 main
        successfulCompactCall(
          "Compacted summary number four covering all progress made during turn three.",
        ), // turn 4 compact (rapid refill #3 -> trips)
        successfulTurnCall(LONG_TURN_TEXT), // turn 4 main
      ],
      captures,
    );

    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Rapid Refill Test",
      body: "Work across several turns.",
      allowSet: null,
      prompt: "Start the task.",
      agentId: "fork-rapid-refill-agent",
      maxTurns: 10,
      pendingUserInputDrainer: alwaysContinueDrainer(),
    });

    expect(result.isError).toBe(true);
    expect(result.output).toBe(RAPID_REFILL_FAILURE_TEXT);
    const mainCalls = captures.filter((c) => !c.isCompaction);
    // Terminated at the start of turn 5, before a 6th main request was sent.
    expect(mainCalls.length).toBe(5);
  });

  it("archives oversized tool output before deciding whether the fork fits", async () => {
    const providerId = `fork-archive-${crypto.randomUUID()}` as ProviderId;
    const model = "gpt-6.2-astra";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 50_000,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const captures: Capture[] = [];
    registerScriptedProvider(providerId, [successfulTurnCall(LONG_TURN_TEXT)], captures);
    const callId = crypto.randomUUID();
    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, mkdtempSync(join(tmpdir(), "fork-output-budget-"))),
      name: "Archive probe",
      body: "Summarize the data.",
      allowSet: null,
      prompt: "Find the total.",
      maxTurns: 1,
      initialMessages: [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        { role: "user", content: [{ type: "text", text: "Find the total." }] },
        { role: "assistant", content: [{ type: "tool_use", name: "Bash", id: callId, input: {} }] },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: callId, content: "12345 ".repeat(60_000) }],
        },
      ],
    });
    expect(result.output).toBe(LONG_TURN_TEXT);
    expect(captures.map((c) => c.isCompaction)).toEqual([false]);
  });

  it("attempts compaction on turn 0 when the inherited transcript is already over the blocking limit", async () => {
    const providerId = `fork-turn0-blocking-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-turn0-blocking-model";
    // contextWindow 24_500 -> effective window 4_500 (20_000 output reserve) ->
    // blocking limit 1_500 tokens (4_500 - 3_000 manual-compact buffer), large
    // enough to fit the composed subagent system prompt plus the summary.
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 24_500,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = mkdtempSync(join(tmpdir(), "fork-turn0-blocking-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        successfulCompactCall(
          "Compacted summary of the oversized initial prompt with all key details.",
        ),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
    );

    const oversizedPrompt = "x".repeat(6_400); // ~1_600 estimated tokens, over the 1_500 limit
    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Turn 0 Blocking Test",
      body: "Handle the oversized inherited transcript.",
      allowSet: null,
      prompt: "Start the task.",
      agentId: "fork-turn0-blocking-agent",
      initialMessages: [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        { role: "user", content: [{ type: "text", text: oversizedPrompt }] },
      ],
    });

    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_TURN_TEXT);
    const compactionCalls = captures.filter((c) => c.isCompaction);
    const mainCalls = captures.filter((c) => !c.isCompaction);
    expect(compactionCalls.length).toBe(1);
    expect(mainCalls.length).toBe(1);
    // The turn-0 send used the compacted (tiny) transcript, not the oversized one.
    expect(mainCalls[0]?.messageCount).toBe(2);
  });

  it("finishes with a terminal 'Prompt is too long' error instead of sending when still over the blocking limit after a failed compaction", async () => {
    const providerId = `fork-turn0-ptl-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-turn0-ptl-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 23_500,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = mkdtempSync(join(tmpdir(), "fork-turn0-ptl-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        FAILED_COMPACT_CALL, // compact attempt 1
        FAILED_COMPACT_CALL, // compact attempt 2 (outer retry)
      ],
      captures,
    );

    const oversizedPrompt = "x".repeat(2_400);
    const result = await onFakeClock(() =>
      runForkLoopExternal({
        ctx: makeCtx(providerId, model, cwd),
        name: "Turn 0 Prompt Too Long Test",
        body: "Handle the oversized inherited transcript.",
        allowSet: null,
        prompt: "Start the task.",
        agentId: "fork-turn0-ptl-agent",
        initialMessages: [
          { role: "system", content: [{ type: "text", text: "sys" }] },
          { role: "user", content: [{ type: "text", text: oversizedPrompt }] },
        ],
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toBe(FORK_PROMPT_TOO_LONG_MESSAGE);
    // Only the 2 failed compaction calls happened -- no request was ever sent.
    expect(captures.length).toBe(2);
    expect(captures.every((c) => c.isCompaction)).toBe(true);
  });

  describe("env override blocking/micro/full compaction paths", () => {
    const providerId = `fork-env-test-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-env-test-model";
    const envBackup: Record<string, string | undefined> = {};
    const envKeys = [
      "OTHERSIDE_AUTO_COMPACT_WINDOW",
      "OTHERSIDE_MICROCOMPACT",
      "OTHERSIDE_MICROCOMPACT_KEEP",
      "OTHERSIDE_MICROCOMPACT_RATIO",
      "OTHERSIDE_DISABLE_MICROCOMPACT",
    ];

    beforeEach(() => {
      resetRuntimeModelsForTests();
      registerRuntimeModel({
        id: model,
        displayName: model,
        contextWindow: 200_000,
        provider: providerId,
        efforts: [],
        defaultEffort: null,
      });
      for (const key of envKeys) {
        envBackup[key] = process.env[key];
      }
    });

    afterEach(() => {
      resetRuntimeModelsForTests();
      for (const key of envKeys) {
        if (envBackup[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = envBackup[key];
        }
      }
    });

    it("blocking path uses resolved window under env override", () => {
      const ctx = makeCtx(providerId, model, "/mock-cwd");
      const fork: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];
      // With 80,000 tokens
      const lastUsage = {
        inputTokens: 80_000,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      };

      // Without env override: context window is 200,000. Limit is 177,000.
      // 80,000 is under the limit.
      expect(isForkOverBlockingLimit(fork, ctx, lastUsage)).toBe(false);

      // With env override: context window is 100,000. Limit is 77,000.
      // 80,000 is over the limit.
      process.env.OTHERSIDE_AUTO_COMPACT_WINDOW = "100k";
      expect(isForkOverBlockingLimit(fork, ctx, lastUsage)).toBe(true);
    });

    it("micro compact path uses resolved window under env override", () => {
      const ctx = makeCtx(providerId, model, "/mock-cwd");

      // We set up micro compact settings
      process.env.OTHERSIDE_MICROCOMPACT = "token";
      process.env.OTHERSIDE_MICROCOMPACT_KEEP = "1";
      process.env.OTHERSIDE_MICROCOMPACT_RATIO = "0.04";
      delete process.env.OTHERSIDE_DISABLE_MICROCOMPACT;

      // We have a tool use and a tool result
      const fork: Message[] = [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_1", name: "Read", input: {} }],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "some long content" }],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "call_2", name: "Read", input: {} }],
          usage: {
            inputTokens: 5_000,
            outputTokens: 0,
            cacheCreationInputTokens: 0,
            cacheReadInputTokens: 0,
          },
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_2", content: "some long content 2" }],
        },
      ];

      // Case 1: Without override, window is 200k.
      // Auto compact threshold is 180k.
      // used = 5000 tokens.
      // ratio = 5000 / 180k = 0.027 < OTHERSIDE_MICROCOMPACT_RATIO (0.04).
      // Should NOT micro-compact.
      maybeMicroCompactFork(fork, ctx, null, () => {});
      const block1 = fork[2]?.content[0];
      expect(block1?.type).toBe("tool_result");
      if (block1 && block1.type === "tool_result") {
        expect(block1.content).not.toBe("[Old tool result content cleared]");
      }

      // Case 2: With override, window is 100k.
      // Auto compact threshold is 80k.
      // used = 5000 tokens.
      // ratio = 5000 / 80k = 0.0625 >= OTHERSIDE_MICROCOMPACT_RATIO (0.04).
      // Should micro-compact.
      process.env.OTHERSIDE_AUTO_COMPACT_WINDOW = "100k";

      let sidechainRecordAppended = false;
      maybeMicroCompactFork(fork, ctx, null, (rec) => {
        if (
          rec.type === "content_replacement" &&
          rec.replacement === "[Old tool result content cleared]"
        ) {
          sidechainRecordAppended = true;
        }
      });

      const block2 = fork[2]?.content[0];
      expect(block2?.type).toBe("tool_result");
      if (block2 && block2.type === "tool_result") {
        expect(block2.content).toBe("[Old tool result content cleared]");
      }
      // The second tool result should remain intact
      const block3 = fork[4]?.content[0];
      expect(block3?.type).toBe("tool_result");
      if (block3 && block3.type === "tool_result") {
        expect(block3.content).toBe("some long content 2");
      }
      expect(sidechainRecordAppended).toBe(true);
    });

    it("full/auto compact path uses resolved window under env override", async () => {
      const ctx = makeCtx(providerId, model, "/mock-cwd");

      // Mock provider behavior for compaction summarization
      const captures: Capture[] = [];
      registerScriptedProvider(
        providerId,
        [
          successfulCompactCall(
            "Compacted summary generated under the configured test context window override.",
          ),
        ],
        captures,
      );

      const fork: Message[] = [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        { role: "user", content: [{ type: "text", text: "hello" }] },
      ];

      const lastUsage = {
        inputTokens: 100_000,
        outputTokens: 0,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: 0,
      };

      // Without env override: context window is 200,000. threshold is Math.min(180k, 177k) = 177k.
      // 100,000 is under the threshold. should skip.
      const resWithout = await maybeCompactFork(fork, ctx, lastUsage, []);
      expect(resWithout).toBe("skipped");

      // With env override: context window is 100,000. threshold is Math.min(80k, 77k) = 77k.
      // 100,000 is over the threshold. should compact.
      process.env.OTHERSIDE_AUTO_COMPACT_WINDOW = "100k";
      const resWith = await maybeCompactFork(fork, ctx, lastUsage, []);
      expect(resWith).toBe("compacted");
      expect(fork.length).toBe(2);
      expect(fork[0]?.role).toBe("system");
      expect(fork[1]?.role).toBe("user");
      const userBlock = fork[1]?.content[0];
      expect(userBlock?.type).toBe("text");
      if (userBlock && userBlock.type === "text") {
        expect(userBlock.text).toContain(
          "Compacted summary generated under the configured test context window override.",
        );
      }
    });
  });
});

// The Opus 5.5 catalog entry re-registered under a test provider id, so the
// fork runs against its real window and declared compaction trigger.
function registerOpus55Route(providerId: ProviderId, model: string): void {
  const catalogEntry = ANTHROPIC_MODELS.find((entry) => entry.id === "claude-opus-5-5");
  if (catalogEntry === undefined) throw new Error("Opus 5.5 catalog entry is missing");
  registerRuntimeModel({ ...catalogEntry, id: model, provider: providerId });
}

function turnCallWithUsage(text: string, usage: MessageUsageSnapshot): ProviderEvent[] {
  return [
    { kind: "text_delta", text },
    { kind: "usage", ...usage },
    { kind: "message_stop", stop_reason: "stop" },
  ];
}

function promptTooLongRefusal(providerId: ProviderId): ProviderHttpError {
  return new ProviderHttpError({
    provider: providerId,
    status: 400,
    body: JSON.stringify({
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "prompt is too long: 1000106 tokens > 1000000 maximum",
      },
    }),
  });
}

describe("fork context overflow on a 1M-token model", () => {
  beforeEach(() => {
    isolateCompactConfig();
  });

  afterEach(() => {
    removeRegisteredScriptedProviders();
    restoreCompactConfig();
    resetRuntimeModelsForTests();
  });

  it("compacts an inherited transcript once the fork's own reported usage crosses the trigger", async () => {
    const providerId = `fork-own-usage-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-own-usage-model";
    registerOpus55Route(providerId, model);
    const cwd = mkdtempSync(join(tmpdir(), "fork-own-usage-"));
    const captures: Capture[] = [];
    // The inherited parent reply reports ~532k tokens of context; the fork's
    // own first response reports ~969k, past the 967k trigger, while the text
    // the fork appended estimates to a few hundred tokens.
    const parentUsage: MessageUsageSnapshot = {
      inputTokens: 2,
      outputTokens: 13_416,
      cacheCreationInputTokens: 3_068,
      cacheReadInputTokens: 515_993,
    };
    const forkUsage: MessageUsageSnapshot = {
      inputTokens: 2,
      outputTokens: 300,
      cacheCreationInputTokens: 900,
      cacheReadInputTokens: 968_000,
    };
    registerScriptedProvider(
      providerId,
      [
        turnCallWithUsage(LONG_TURN_TEXT, forkUsage),
        successfulCompactCall(
          "Compacted summary of the fork progress recorded before crossing the trigger.",
        ),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
    );

    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Own Usage Test",
      body: "Keep working on the inherited task.",
      allowSet: null,
      prompt: "Continue the inherited task.",
      agentId: "fork-own-usage-agent",
      maxTurns: 2,
      pendingUserInputDrainer: alwaysContinueDrainer(),
      initialMessages: [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        { role: "user", content: [{ type: "text", text: "Parent request." }] },
        {
          role: "assistant",
          content: [{ type: "text", text: "Parent reply." }],
          usage: parentUsage,
        },
        { role: "user", content: [{ type: "text", text: "Continue the inherited task." }] },
      ],
    });

    expect(result.isError).toBe(false);
    expect(captures.map((c) => c.isCompaction)).toEqual([false, true, false]);
    expect(captures[2]?.messageCount).toBe(2);
  });

  it("compacts and resends once when the provider refuses a subagent request as too long", async () => {
    const providerId = `fork-refusal-retry-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-refusal-retry-model";
    registerOpus55Route(providerId, model);
    const cwd = mkdtempSync(join(tmpdir(), "fork-refusal-retry-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        promptTooLongRefusal(providerId),
        successfulCompactCall(
          "Compacted summary of the refused transcript ready for a clean retry send.",
        ),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
    );

    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Refusal Retry Test",
      body: "Finish the task.",
      allowSet: null,
      prompt: "Start the task.",
      agentId: "fork-refusal-retry-agent",
      maxTurns: 1,
    });

    expect(result.isError).toBe(false);
    expect(result.output).toBe(LONG_TURN_TEXT);
    expect(captures.map((c) => c.isCompaction)).toEqual([false, true, false]);
    expect(captures[2]?.messageCount).toBe(2);
  });

  it("ends the fork with the refusal when the resent request is refused again", async () => {
    const providerId = `fork-refusal-twice-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-refusal-twice-model";
    registerOpus55Route(providerId, model);
    const cwd = mkdtempSync(join(tmpdir(), "fork-refusal-twice-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        promptTooLongRefusal(providerId),
        successfulCompactCall(
          "Compacted summary of the refused transcript ready for a clean retry send.",
        ),
        promptTooLongRefusal(providerId),
      ],
      captures,
    );

    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Refusal Twice Test",
      body: "Finish the task.",
      allowSet: null,
      prompt: "Start the task.",
      agentId: "fork-refusal-twice-agent",
    });

    expect(result.isError).toBe(true);
    expect(result.output).toContain("fork error:");
    expect(result.output).toContain("prompt is too long");
    expect(captures.map((c) => c.isCompaction)).toEqual([false, true, false]);
  });

  it("ends the fork with the refusal when the compaction it triggers fails", async () => {
    const providerId = `fork-refusal-compact-fail-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-refusal-compact-fail-model";
    registerOpus55Route(providerId, model);
    const cwd = mkdtempSync(join(tmpdir(), "fork-refusal-compact-fail-"));
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [promptTooLongRefusal(providerId), FAILED_COMPACT_CALL, FAILED_COMPACT_CALL],
      captures,
    );

    const result = await onFakeClock(() =>
      runForkLoopExternal({
        ctx: makeCtx(providerId, model, cwd),
        name: "Refusal Compact Fail Test",
        body: "Finish the task.",
        allowSet: null,
        prompt: "Start the task.",
        agentId: "fork-refusal-compact-fail-agent",
      }),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("prompt is too long");
    expect(captures.map((c) => c.isCompaction)).toEqual([false, true, true]);
  });
});

describe("fork compaction prompt cache, spend, errors, rehydration, resume, and disable knobs", () => {
  const VALID_SUMMARY =
    "Compacted summary preserving all technical decisions, edits, and next steps for continuation.";
  const EXTRA_TOOL: ProviderToolDeclaration = {
    name: "CustomForkTool",
    description: "Custom tool declared for the fork.",
    input_schema: { type: "object" },
  };
  const tempDirs: string[] = [];
  const assembledSessions: string[] = [];

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  beforeEach(() => {
    isolateCompactConfig();
    clearReadStateForScope(MAIN_SCOPE);
    clearBackgroundTasks();
    clearForkLifecyclesForTests();
  });

  afterEach(() => {
    removeRegisteredScriptedProviders();
    restoreCompactConfig();
    resetRuntimeModelsForTests();
    clearReadStateForScope(MAIN_SCOPE);
    clearBackgroundTasks();
    for (const sessionId of assembledSessions.splice(0)) clearAssembledTurn(sessionId);
    clearForkLifecyclesForTests();
    for (const dir of tempDirs.splice(0)) removeScratch(dir);
  });

  it("preserves named fork system prompt, real declarations, and skips composeMessages during compaction", async () => {
    const providerId = `fork-named-cache-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-named-cache-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = tempDir("fork-named-cache-");
    const captures: Capture[] = [];
    let composeCalled = false;
    let onCompactSucceededCalled = false;
    registerScriptedProvider(
      providerId,
      [
        successfulTurnCall(LONG_TURN_TEXT),
        successfulCompactCall(VALID_SUMMARY),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
      {
        onCompose: (_harness, history) => {
          composeCalled = true;
          return history;
        },
        onCompactionSucceeded: () => {
          onCompactSucceededCalled = true;
        },
      },
    );

    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Named Cache Fork",
      body: "System body marker for named fork cache test.",
      allowSet: new Set(["CustomForkTool"]),
      extraDeclarations: [EXTRA_TOOL],
      prompt: "Run the named fork task.",
      agentId: "fork-named-cache-agent",
      maxTurns: 2,
      pendingUserInputDrainer: alwaysContinueDrainer(),
    });

    expect(result.isError).toBe(false);
    expect(composeCalled).toBe(false);
    expect(onCompactSucceededCalled).toBe(true);
    const compactCapture = captures.find((c) => c.isCompaction);
    const postCompactMain = captures[2];
    expect(compactCapture).toBeDefined();
    expect(compactCapture?.messages[0]?.role).toBe("system");
    expect(JSON.stringify(compactCapture?.messages[0])).toContain(
      "System body marker for named fork cache test.",
    );
    expect(compactCapture?.messages.filter((m) => m.role === "system")).toHaveLength(1);
    expect(compactCapture?.tools.some((t) => t.name === "CustomForkTool")).toBe(true);
    expect(postCompactMain?.messages[0]?.role).toBe("system");
  });

  it("passes parentTurn.harness and real declarations for inherited-context fork compaction", async () => {
    const providerId = `fork-inherited-cache-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-inherited-cache-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = tempDir("fork-inherited-cache-");
    const ctx = makeCtx(providerId, model, cwd);
    const parentHarness: ComposedHarness = {
      layers: [],
      combined: "PARENT_HARNESS_MARKER",
      systemBlocks: [{ text: "PARENT_HARNESS_MARKER" }],
      userPrepend: [],
      midSystemPromotion: "off",
    };
    assembledSessions.push(ctx.sessionId);
    setAssembledTurn(ctx.sessionId, {
      route: { provider: providerId, model },
      harness: parentHarness,
      tools: [EXTRA_TOOL],
    });
    const seenHarnesses: unknown[] = [];
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        successfulTurnCall(LONG_TURN_TEXT),
        successfulCompactCall(VALID_SUMMARY),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
      {
        onCompose: (harness, history) => {
          seenHarnesses.push(harness);
          return history;
        },
      },
    );

    const result = await runForkLoopExternal({
      ctx,
      name: "Inherited Cache Fork",
      body: "Continue parent work.",
      allowSet: new Set(["CustomForkTool"]),
      extraDeclarations: [EXTRA_TOOL],
      inheritParentTurn: true,
      prompt: "Continue inherited work.",
      agentId: "fork-inherited-cache-agent",
      maxTurns: 2,
      pendingUserInputDrainer: alwaysContinueDrainer(),
      initialMessages: [
        { role: "user", content: [{ type: "text", text: "Parent request." }] },
        { role: "assistant", content: [{ type: "text", text: "Parent answer." }] },
      ],
    });

    expect(result.isError).toBe(false);
    expect(seenHarnesses.every((h) => h === parentHarness)).toBe(true);
    const compactCapture = captures.find((c) => c.isCompaction);
    expect(compactCapture?.tools.some((t) => t.name === "CustomForkTool")).toBe(true);
  });

  it("emits fork_usage without contextTokens for compaction spend, including on short-summary failure", async () => {
    const providerId = `fork-compact-spend-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-compact-spend-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = tempDir("fork-compact-spend-");
    const captures: Capture[] = [];
    const events: ForkEvent[] = [];
    registerScriptedProvider(
      providerId,
      [
        turnCallWithUsage(LONG_TURN_TEXT, {
          inputTokens: 100,
          outputTokens: 50,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          contextTokens: 5_000,
        }),
        turnCallWithUsage("too short", {
          inputTokens: 420,
          outputTokens: 30,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
          contextTokens: 4_900,
        }),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
    );

    const result = await runForkLoopExternal({
      ctx: makeCtx(providerId, model, cwd),
      name: "Compact Spend Test",
      body: "Test spend reporting.",
      allowSet: null,
      prompt: "Start spend test.",
      agentId: "fork-compact-spend-agent",
      forkId: `fork-spend-${crypto.randomUUID()}`,
      maxTurns: 2,
      pendingUserInputDrainer: alwaysContinueDrainer(),
      sink: (event) => events.push(event),
    });

    expect(result.isError).toBe(false);
    // Quality gate rejected the short summary so turn 1 sent the uncompacted transcript.
    expect(captures[2]?.messageCount).toBeGreaterThan(2);
    const usageEvents = events.filter(
      (ev): ev is Extract<ForkEvent, { kind: "fork_usage" }> => ev.kind === "fork_usage",
    );
    const compactUsage = usageEvents.find((ev) => ev.inputTokens === 420 && ev.outputTokens === 30);
    expect(compactUsage).toBeDefined();
    expect("contextTokens" in (compactUsage ?? {})).toBe(false);
  });

  it("propagates AbortError from compactFork without returning failed", async () => {
    const providerId = `fork-compact-abort-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-compact-abort-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const controller = new AbortController();
    controller.abort();
    const cwd = tempDir("fork-compact-abort-");
    registerScriptedProvider(providerId, [new Error("aborted")], []);
    const fork: Message[] = [
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ];

    const caught = await compactFork(fork, {
      ...makeCtx(providerId, model, cwd),
      abortSignal: controller.signal,
    }).catch((err) => err);

    expect(caught).toBeInstanceOf(AbortError);
  });

  it("finishes via finishQuotaExhausted when proactive or reactive compaction hits quota_exhausted", async () => {
    for (const mode of ["proactive", "reactive"] as const) {
      const providerId = `fork-compact-quota-${mode}-${crypto.randomUUID()}` as ProviderId;
      const model = `fork-compact-quota-${mode}-model`;
      registerRuntimeModel({
        id: model,
        displayName: model,
        contextWindow: mode === "proactive" ? 33_100 : 1_000_000,
        provider: providerId,
        efforts: [],
        defaultEffort: null,
      });
      const quotaEvent: ProviderEvent = {
        kind: "quota_exhausted",
        provider: providerId,
        model,
        resetEpochMs: 1_750_000_000_000,
        message: `quota spent (${mode})`,
        reason: "rate_limited",
      };
      const cwd = tempDir(`fork-compact-quota-${mode}-`);
      const events: ForkEvent[] = [];
      registerScriptedProvider(
        providerId,
        mode === "proactive"
          ? [successfulTurnCall(LONG_TURN_TEXT), [quotaEvent]]
          : [promptTooLongRefusal(providerId), [quotaEvent]],
        [],
      );

      const result = await runForkLoopExternal({
        ctx: makeCtx(providerId, model, cwd),
        name: `Quota ${mode}`,
        body: "Test quota propagation.",
        allowSet: null,
        prompt: "Start quota test.",
        agentId: `fork-quota-${mode}`,
        maxTurns: 2,
        pendingUserInputDrainer: alwaysContinueDrainer(),
        sink: (event) => events.push(event),
      });

      expect(result.isError).toBe(true);
      expect(result.quotaExhausted).toEqual({
        provider: providerId,
        model,
        resetEpochMs: 1_750_000_000_000,
        message: `quota spent (${mode})`,
        reason: "rate_limited",
      });
      expect(events.some((ev) => ev.kind === "fork_quota_exhausted")).toBe(true);
    }
  });

  it("rehydrates only fork scope, clears discarded reads, prunes toolOutputArchive in place, preserves voice notice and structured output, and persists compaction_mark", async () => {
    const providerId = `fork-scoped-rehydrate-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-scoped-rehydrate-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = tempDir("fork-scoped-rehydrate-");
    const mainFile = join(cwd, "main-only.ts");
    const keptForkFiles: string[] = [];
    writeFileSync(mainFile, "export const mainFile = true;\n");
    readSetInsert(MAIN_SCOPE, mainFile);

    const forkId = `fork-scoped-${crypto.randomUUID()}`;
    clearReadStateForScope(forkId);
    for (let i = 0; i < 6; i += 1) {
      const filePath = join(cwd, `fork-file-${i}.ts`);
      writeFileSync(filePath, `export const fileIndex = ${i};\n`);
      readSetInsert(forkId, filePath);
      keptForkFiles.push(filePath);
    }

    const ownedTask = startTask({
      parentToolCallId: "tc-child",
      agentName: "Owned Helper",
      ownerId: forkId,
      provider: providerId,
      model,
    });
    startTask({
      parentToolCallId: "tc-main",
      agentName: "Unrelated Main Helper",
      provider: providerId,
      model,
    });

    const archive: ToolOutputArchive = {
      observedCallIds: new Set(["old-call"]),
      notices: new Map([["old-call", "<persisted-output>old</persisted-output>"]]),
    };
    const sidechain: SidechainRecord[] = [];
    registerScriptedProvider(providerId, [successfulCompactCall(VALID_SUMMARY)], []);

    const ctx: RequestContext = {
      ...makeCtx(providerId, model, cwd),
      toolOutputArchive: archive,
    };
    const fork: Message[] = [
      { role: "system", content: [{ type: "text", text: "Subagent system." }] },
      {
        role: "user",
        content: [
          { type: "text", text: `Earlier context with ${VOICE_CALL_COMPACT_SUMMARY_NOTICE}` },
        ],
      },
    ];

    const outcome = await compactFork(fork, ctx, [EXTRA_TOOL], {
      harness: null,
      forkId,
      needsStructuredOutput: true,
      appendSidechainRecord: (record) => sidechain.push(record),
    });

    expect(outcome).toBe("compacted");
    expect(ctx.toolOutputArchive).toBe(archive);
    expect(archive.observedCallIds.size).toBe(0);
    expect(archive.notices.size).toBe(0);
    expect(fork).toHaveLength(2);
    expect(fork[0]?.role).toBe("system");
    expect(fork[1]?.role).toBe("user");
    const serialized = JSON.stringify(fork);
    expect(serialized).toContain(VOICE_CALL_COMPACT_SUMMARY_NOTICE);
    expect(serialized).toContain(ownedTask.id);
    expect(serialized).not.toContain("Unrelated Main Helper");
    expect(serialized).not.toContain(mainFile);
    expect(serialized).toContain(STRUCTURED_OUTPUT_FORCING_INSTRUCTION);

    const remainingCount = keptForkFiles.filter((p) => readSetContains(forkId, p)).length;
    expect(remainingCount).toBe(5);
    expect(readSetContains(MAIN_SCOPE, mainFile)).toBe(true);

    const mark = sidechain.find((r) => r.type === "compaction_mark");
    expect(mark).toBeDefined();
    if (mark?.type === "compaction_mark") {
      expect(mark.summary_ref).toBe(VALID_SUMMARY);
      expect(mark.includedVoiceCallTalk).toBe(true);
    }
    clearReadStateForScope(forkId);
  });

  it("persists compaction_mark to sidechain JSONL and resumes compacted inherited fork without re-prepending baseMessages or leaking MAIN_SCOPE", async () => {
    const providerId = `fork-resume-compact-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-resume-compact-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = tempDir("fork-resume-compact-");
    const mainFile = join(cwd, "main-leak.ts");
    writeFileSync(mainFile, "export const shouldNotLeak = true;\n");
    readSetInsert(MAIN_SCOPE, mainFile);
    startTask({
      parentToolCallId: "tc-main-leak",
      agentName: "Main Leak Task",
      provider: providerId,
      model,
    });

    const ctx = makeCtx(providerId, model, cwd);
    const forkId = `fork-resume-${crypto.randomUUID()}`;
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        successfulTurnCall(LONG_TURN_TEXT),
        successfulCompactCall(VALID_SUMMARY),
        successfulTurnCall(LONG_TURN_TEXT),
        successfulTurnCall(LONG_TURN_TEXT),
      ],
      captures,
    );

    const initialMessages: Message[] = [
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "user", content: [{ type: "text", text: "PARENT_BASE_PROMPT_TO_DROP" }] },
      { role: "assistant", content: [{ type: "text", text: "Parent reply." }] },
    ];
    const firstResult = await runForkLoopExternal({
      ctx,
      name: "Resume Compact Test",
      body: "Test resume after compaction.",
      allowSet: null,
      prompt: "Start compact resume test.",
      agentId: "fork-resume-compact-agent",
      forkId,
      maxTurns: 2,
      initialMessages,
      pendingUserInputDrainer: alwaysContinueDrainer(),
    });
    expect(firstResult.isError).toBe(false);

    const records = await loadSubagentTranscript({ cwd, sessionId: ctx.sessionId, forkId });
    expect(records.some((r) => r.type === "compaction_mark")).toBe(true);
    const rebuilt = sessionRecordsToMessages(records, { readScope: null, taskOwnerId: null });
    expect(JSON.stringify(rebuilt)).not.toContain(mainFile);
    expect(JSON.stringify(rebuilt)).not.toContain("Main Leak Task");

    // Re-register with baseMessages and complete task so resumeForkWithMessage hits lifecycle.ts directly.
    const task = startTask({
      parentToolCallId: "tc-resume-target",
      agentName: "Resume Target",
      provider: providerId,
      model,
      cwd,
      sessionId: ctx.sessionId,
    });
    const dispose = registerRunningFork(
      forkId,
      "Resume Target",
      {
        ctx,
        name: "Resume Target",
        body: "Test resume after compaction.",
        allowSet: null,
        prompt: "Start compact resume test.",
        forkId,
        initialMessages,
      },
      ctx,
    );
    completeTaskForRun(taskRunRef(task), { content: "done", isError: false });
    // Mirror the finished task onto the registered profile for resumeForkWithMessage.
    const resumeOut = await resumeForkWithMessage(forkId, "Follow up after compaction.", ctx);
    dispose();
    expect(resumeOut.delivered).toBe(true);
    const resumedCapture = captures.at(-1);
    expect(JSON.stringify(resumedCapture?.messages)).not.toContain("PARENT_BASE_PROMPT_TO_DROP");
    expect(JSON.stringify(resumedCapture?.messages)).toContain("Compacted summary preserving");
    expect(JSON.stringify(resumedCapture?.messages)).not.toContain(mainFile);
    expect(JSON.stringify(resumedCapture?.messages)).not.toContain("Main Leak Task");
  });

  it("gates proactive, turn-0 blocking, and reactive context_full compaction on autoCompact config and env disable knobs", async () => {
    const cases: Array<{ label: string; apply: () => void }> = [
      {
        label: "autoCompact: false",
        apply: () => {
          writeFileSync(
            join(isolatedConfigDir, "settings.json"),
            JSON.stringify({ autoCompact: false }),
          );
        },
      },
      {
        label: "OTHERSIDE_DISABLE_AUTO_COMPACT=1",
        apply: () => {
          process.env.OTHERSIDE_DISABLE_AUTO_COMPACT = "1";
        },
      },
      {
        label: "OTHERSIDE_DISABLE_COMPACT=1",
        apply: () => {
          process.env.OTHERSIDE_DISABLE_COMPACT = "1";
        },
      },
    ];

    for (const testCase of cases) {
      resetIsolatedCompactConfig();
      testCase.apply();

      // Proactive + turn-0 blocking limit terminates cleanly without calling compaction.
      const p0 = `fork-disable-t0-${crypto.randomUUID()}` as ProviderId;
      const m0 = "fork-disable-t0-model";
      registerRuntimeModel({
        id: m0,
        displayName: m0,
        contextWindow: 23_500,
        provider: p0,
        efforts: [],
        defaultEffort: null,
      });
      const c0: Capture[] = [];
      registerScriptedProvider(p0, [], c0);
      const r0 = await runForkLoopExternal({
        ctx: makeCtx(p0, m0, tempDir("fork-disable-t0-")),
        name: `Disable T0 ${testCase.label}`,
        body: "Should terminate immediately.",
        allowSet: null,
        prompt: "Start.",
        initialMessages: [
          { role: "system", content: [{ type: "text", text: "sys" }] },
          { role: "user", content: [{ type: "text", text: "x".repeat(2_400) }] },
        ],
      });
      expect(r0.isError).toBe(true);
      expect(r0.output).toBe(FORK_PROMPT_TOO_LONG_MESSAGE);
      expect(c0).toHaveLength(0);

      // Reactive context_full skips compactFork and goes straight to finishForkError.
      const p1 = `fork-disable-rx-${crypto.randomUUID()}` as ProviderId;
      const m1 = "fork-disable-rx-model";
      registerOpus55Route(p1, m1);
      const c1: Capture[] = [];
      registerScriptedProvider(p1, [promptTooLongRefusal(p1)], c1);
      const r1 = await runForkLoopExternal({
        ctx: makeCtx(p1, m1, tempDir("fork-disable-rx-")),
        name: `Disable RX ${testCase.label}`,
        body: "Should fail directly.",
        allowSet: null,
        prompt: "Start.",
      });
      expect(r1.isError).toBe(true);
      expect(r1.output).toContain("prompt is too long");
      expect(c1.map((c) => c.isCompaction)).toEqual([false]);
    }
  });

  it("resets compactFailures to 0 when a compaction succeeds", async () => {
    const providerId = `fork-failures-reset-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-failures-reset-model";
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 33_100,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    const cwd = tempDir("fork-failures-reset-");
    const captures: Capture[] = [];
    registerScriptedProvider(
      providerId,
      [
        successfulTurnCall(LONG_TURN_TEXT), // turn 0
        FAILED_COMPACT_CALL, // turn 1 fail #1 (2 calls)
        FAILED_COMPACT_CALL,
        successfulTurnCall(LONG_TURN_TEXT), // turn 1
        FAILED_COMPACT_CALL, // turn 2 fail #2 (2 calls)
        FAILED_COMPACT_CALL,
        successfulTurnCall(LONG_TURN_TEXT), // turn 2
        successfulCompactCall(VALID_SUMMARY), // turn 3 success -> resets compactFailures to 0
        successfulTurnCall(LONG_TURN_TEXT), // turn 3
        FAILED_COMPACT_CALL, // turn 4 fail #1 again (would have been skipped if not reset)
        FAILED_COMPACT_CALL,
        successfulTurnCall(LONG_TURN_TEXT), // turn 4
      ],
      captures,
    );

    const result = await onFakeClock(() =>
      runForkLoopExternal({
        ctx: makeCtx(providerId, model, cwd),
        name: "Failure Reset Test",
        body: "Reset breaker on success.",
        allowSet: null,
        prompt: "Start.",
        agentId: "fork-failures-reset-agent",
        maxTurns: 5,
        pendingUserInputDrainer: alwaysContinueDrainer(),
      }),
    );

    expect(result.isError).toBe(false);
    // 2 failures (4 calls) + 1 success (1 call) + 1 failure after reset (2 calls) = 7.
    expect(captures.filter((c) => c.isCompaction)).toHaveLength(7);
  });

  it("uses providerCompactOutputLimit for fork guards and contextRoomFor", () => {
    const providerId = `fork-output-limit-${crypto.randomUUID()}` as ProviderId;
    const model = "fork-output-limit-model";
    registerProviderConfig({
      provider: {
        id: providerId,
        api: "anthropic-messages",
        sourceId: "builtin",
        label: "Output Limit Test",
        shortKey: "olt",
      },
      models: [{ id: model, maxTokens: 4_000 }],
      auth: {
        load: () => null,
        save: () => {},
        clear: () => {},
        isConfigured: () => false,
      },
      defaultModelId: model,
      fingerprint: () => "olt",
      translateRequest: () => ({}),
      translateResponse: async function* () {},
      stream: async function* () {},
      promptAdapter: () => ({}),
      composeMessages: (_h: unknown, msgs: Message[]) => msgs,
    } as unknown as Parameters<typeof registerProviderConfig>[0]);
    registerRuntimeModel({
      id: model,
      displayName: model,
      contextWindow: 100_000,
      provider: providerId,
      efforts: [],
      defaultEffort: null,
    });
    try {
      const ctx = makeCtx(providerId, model, "/mock-cwd");
      // With maxTokens = 4_000 (instead of default 20_000 reserve):
      // autoCompactTrigger = 100_000 - 4_000 - 13_000 = 83_000
      // blockingCeiling    = 100_000 - 4_000 - 3_000  = 93_000
      expect(contextRoomFor([], () => null, ctx)?.threshold).toBe(83_000);
      expect(
        isForkOverBlockingLimit([], ctx, {
          inputTokens: 90_000,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        }),
      ).toBe(false);
      expect(
        isForkOverBlockingLimit([], ctx, {
          inputTokens: 93_000,
          outputTokens: 0,
          cacheCreationInputTokens: 0,
          cacheReadInputTokens: 0,
        }),
      ).toBe(true);
    } finally {
      unregisterProviderConfig(providerId);
    }
  });
});
