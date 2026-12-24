import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runForkLoopExternal } from "@/engine/background/subagents/dispatcher.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { lineToRecords } from "@/engine/session/record/index.ts";
import { UsageHistoryFold } from "@/engine/session/usage/history.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const providerId = "deepseek" as RequestContext["provider"];
const model = "deepseek-chat";
const SESSION = "44444444-4444-4444-8444-444444444444";

let root: string;
let cwd: string;
let savedConfigDir: string | undefined;
let savedEphemeral: string | undefined;

let served = 0;

function registerProvider(turns: ProviderEvent[][]): void {
  served = 0;
  providers.register({
    id: providerId,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    translateRequest: () => ({}),
    startStreamAttempt: () => {
      const events = turns[served] ?? [];
      served += 1;
      return {
        events: (async function* () {
          for (const event of events) yield event;
        })(),
        abort: () => {},
      };
    },
    recoverableError: () => ({ kind: "fail", reason: "test" }),
  } as unknown as Provider);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-delegated-spend-"));
  cwd = join(root, "workspace");
  mkdirSync(cwd, { recursive: true });
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  savedEphemeral = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "ephemeral");
});

afterEach(() => {
  providers.removeOverride(providerId);
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (savedEphemeral === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = savedEphemeral;
  removeScratch(root);
});

describe("a delegated agent's spend", () => {
  test("is written once per request into the session it works for", async () => {
    registerProvider([
      [
        { kind: "tool_call_complete", id: "call-1", name: "NoSuchTool", input: {} },
        { kind: "usage", inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 5 },
        { kind: "message_stop", stop_reason: "tool_calls" },
      ],
      [
        {
          kind: "text_delta",
          text: "The delegated work is finished, and this report describes every step the agent took along the way in full.",
        },
        { kind: "usage", inputTokens: 300, outputTokens: 40, thoughtTokens: 6 },
        { kind: "message_stop", stop_reason: "end_turn" },
      ],
    ]);

    const result = await runForkLoopExternal({
      ctx: {
        provider: providerId,
        model,
        effort: null,
        permissionMode: "default",
        sessionId: SESSION,
        cwd,
      },
      name: "Spend Agent",
      body: "Finish normally.",
      allowSet: null,
      prompt: "Finish normally.",
      agentId: "spend-agent",
    });

    expect(result.isError).toBe(false);
    expect(served).toBe(2);
    const sessionUsage = readFileSync(sessionPathForCwd(cwd, SESSION), "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap(lineToRecords);
    expect(sessionUsage).toEqual([
      expect.objectContaining({
        type: "usage",
        provider: providerId,
        model,
        session_id: SESSION,
        request_count: 1,
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 5,
        isSidechain: true,
      }),
      expect.objectContaining({
        type: "usage",
        request_count: 1,
        input_tokens: 300,
        output_tokens: 40,
        thought_tokens: 6,
        isSidechain: true,
      }),
    ]);

    const history = await new UsageHistoryFold(() => new Promise(() => {})).read({
      since: 0,
      until: Date.now() + 3_600_000,
    });
    expect(
      history.rows.map(({ sessionId, requests, tokens }) => ({ sessionId, requests, tokens })),
    ).toEqual([
      {
        sessionId: SESSION,
        requests: 2,
        tokens: { input: 400, cacheRead: 5, cacheWrite: 0, output: 60, reasoning: 6 },
      },
    ]);
  });
});
