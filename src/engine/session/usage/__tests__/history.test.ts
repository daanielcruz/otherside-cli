import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SessionChain,
  type SessionRecord,
  serializeRecord,
} from "@/engine/session/record/index.ts";
import { UsageHistoryFold, type UsageHistoryRange } from "@/engine/session/usage/history.ts";
import * as scan from "@/engine/session/usage/scan.ts";
import { allTimeUsageByProvider, carriedCopy } from "@/engine/session/usage/store.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const SESSION = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ALL: UsageHistoryRange = {
  since: Date.parse("2026-01-01T00:00:00Z"),
  until: Date.parse("2027-01-01T00:00:00Z"),
};

let root: string;
let projectDir: string;
let savedConfigDir: string | undefined;
let savedEphemeral: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-usage-history-"));
  projectDir = join(root, "config", "projects", "-placeholder-project");
  mkdirSync(projectDir, { recursive: true });
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  savedEphemeral = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "ephemeral");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  if (savedEphemeral === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = savedEphemeral;
  removeScratch(root);
});

interface Spend {
  input?: number;
  output?: number;
  thought?: number;
  cacheWrite?: number;
  cacheRead?: number;
  requests?: number;
}

function assistantLine(
  uuid: string,
  timestamp: string,
  provider: string,
  model: string,
  spend: Spend,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    type: "assistant",
    uuid,
    parentUuid: null,
    timestamp,
    sessionId: SESSION,
    version: "1.3.0",
    message: {
      role: "assistant",
      model,
      content: [{ type: "text", text: "answer" }],
      usage: {
        input_tokens: spend.input ?? 0,
        output_tokens: spend.output ?? 0,
        cache_creation_input_tokens: spend.cacheWrite ?? 0,
        cache_read_input_tokens: spend.cacheRead ?? 0,
      },
    },
    _os: {
      route: { provider, model },
      provider,
      model,
      thoughtTokens: spend.thought ?? 0,
      requestCount: spend.requests ?? 1,
    },
    ...extra,
  });
}

function usageLine(
  uuid: string,
  timestamp: string,
  provider: string,
  model: string,
  spend: Spend,
  flags: { isSidechain?: true; rollup?: true; estimated?: true },
): string {
  return JSON.stringify({
    type: "system",
    uuid,
    parentUuid: null,
    timestamp,
    sessionId: SESSION,
    ...(flags.isSidechain ? { isSidechain: true } : {}),
    _os: {
      type: "usage",
      ts: timestamp,
      provider,
      model,
      session_id: SESSION,
      request_count: spend.requests ?? 1,
      input_tokens: spend.input ?? 0,
      output_tokens: spend.output ?? 0,
      thought_tokens: spend.thought ?? 0,
      cache_creation_input_tokens: spend.cacheWrite ?? 0,
      cache_read_input_tokens: spend.cacheRead ?? 0,
      ...flags,
    },
  });
}

function writeSession(id: string, lines: string[]): string {
  const path = join(projectDir, `${id}.jsonl`);
  writeFileSync(path, lines.map((line) => `${line}\n`).join(""));
  return path;
}

function fold(): UsageHistoryFold {
  return new UsageHistoryFold(() => new Promise(() => {}));
}

describe("usage history fold", () => {
  it("gives one row per hour, provider, model and session, counting a delegated agent's spend once", async () => {
    writeSession(SESSION, [
      assistantLine("m1", "2026-07-02T10:05:00.000Z", "anthropic", "claude-placeholder", {
        input: 100,
        output: 20,
        cacheWrite: 300,
        cacheRead: 4000,
      }),
      usageLine(
        "f1",
        "2026-07-02T10:20:00.000Z",
        "anthropic",
        "claude-placeholder",
        { input: 50, output: 5 },
        { isSidechain: true },
      ),
      assistantLine(
        "f1-echo",
        "2026-07-02T10:20:00.000Z",
        "anthropic",
        "claude-placeholder",
        { input: 50, output: 5 },
        { isSidechain: true },
      ),
      usageLine(
        "r1",
        "2026-07-02T08:00:00.000Z",
        "anthropic",
        "claude-placeholder",
        { input: 7000, output: 900, requests: 12 },
        { rollup: true },
      ),
      assistantLine("m2", "2026-07-02T11:59:59.999Z", "codex", "gpt-placeholder", {
        input: 10,
        output: 30,
        thought: 12,
      }),
    ]);

    const history = await fold().read(ALL);

    expect(history.complete).toBe(true);
    expect(history.rows).toEqual([
      {
        hourStart: "2026-07-02T08:00:00.000Z",
        provider: "anthropic",
        providerName: "Anthropic",
        model: "claude-placeholder",
        sessionId: SESSION,
        requests: 12,
        tokens: { input: 7000, cacheRead: 0, cacheWrite: 0, output: 900, reasoning: 0 },
        costUsd: null,
      },
      {
        hourStart: "2026-07-02T10:00:00.000Z",
        provider: "anthropic",
        providerName: "Anthropic",
        model: "claude-placeholder",
        sessionId: SESSION,
        requests: 2,
        tokens: { input: 150, cacheRead: 4000, cacheWrite: 300, output: 25, reasoning: 0 },
        costUsd: null,
      },
      {
        hourStart: "2026-07-02T11:00:00.000Z",
        provider: "codex",
        providerName: "Codex",
        model: "gpt-placeholder",
        sessionId: SESSION,
        requests: 1,
        tokens: { input: 10, cacheRead: 0, cacheWrite: 0, output: 30, reasoning: 12 },
        costUsd: null,
      },
    ]);
  });

  it("prices a pay-per-token provider and leaves a subscription provider unpriced", async () => {
    writeSession(SESSION, [
      assistantLine("p1", "2026-07-02T10:00:00.000Z", "deepseek", "deepseek-chat", {
        input: 1_000_000,
        output: 2_000_000,
        cacheRead: 4_000_000,
      }),
      assistantLine("s1", "2026-07-02T10:00:00.000Z", "anthropic", "claude-placeholder", {
        input: 1_000_000,
        output: 2_000_000,
      }),
    ]);

    const { rows } = await fold().read(ALL);

    const cost = (provider: string) => rows.find((row) => row.provider === provider)?.costUsd;
    expect(cost("deepseek")).toBeCloseTo(0.14 + 2 * 0.28 + 4 * 0.01, 10);
    expect(cost("anthropic")).toBeNull();
  });

  it("reports a provider id the process does not know under its own id", async () => {
    writeSession(SESSION, [
      assistantLine("u1", "2026-07-02T10:00:00.000Z", "retired-provider", "model-placeholder", {
        input: 5,
        output: 6,
      }),
    ]);

    const { rows } = await fold().read(ALL);

    expect(rows).toEqual([
      expect.objectContaining({
        provider: "retired-provider",
        providerName: "retired-provider",
        requests: 1,
        costUsd: null,
      }),
    ]);
  });

  it("adds reasoning to output for a provider that reports it beside output", async () => {
    writeSession(SESSION, [
      assistantLine("g1", "2026-07-02T10:00:00.000Z", "antigravity", "gemini-placeholder", {
        input: 10,
        output: 40,
        thought: 60,
      }),
    ]);

    const { rows } = await fold().read(ALL);

    expect(rows[0]?.tokens).toEqual({
      input: 10,
      cacheRead: 0,
      cacheWrite: 0,
      output: 100,
      reasoning: 60,
    });
  });

  it("places a record with no time of its own at the last time the file gave", async () => {
    const untimed = JSON.parse(
      assistantLine("n1", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", { input: 9 }),
    ) as Record<string, unknown>;
    delete untimed.timestamp;
    writeSession(SESSION, [
      assistantLine("t1", "2026-07-02T13:30:00.000Z", "codex", "gpt-placeholder", { input: 1 }),
      JSON.stringify(untimed),
    ]);

    const { rows } = await fold().read(ALL);

    expect(rows).toEqual([
      expect.objectContaining({
        hourStart: "2026-07-02T13:00:00.000Z",
        requests: 2,
        tokens: expect.objectContaining({ input: 10 }),
      }),
    ]);
  });

  it("counts nothing for the copies a conversation fork carries from its source", async () => {
    const stamp = { sessionId: OTHER, cwd: "/placeholder/project" };
    const source: SessionRecord[] = [
      {
        type: "assistant_message",
        ts: "2026-07-02T10:05:00.000Z",
        content: "answer",
        provider: "deepseek",
        model: "deepseek-chat",
        usage: {
          input_tokens: 100,
          output_tokens: 20,
          thought_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          request_count: 1,
        },
      },
      {
        type: "usage",
        ts: "2026-07-02T10:06:00.000Z",
        provider: "deepseek",
        model: "deepseek-chat",
        session_id: SESSION,
        request_count: 1,
        input_tokens: 40,
        output_tokens: 4,
        thought_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
        estimated: true,
      },
    ];
    const chain = new SessionChain();
    writeSession(
      OTHER,
      source.map((record) => serializeRecord(carriedCopy(record), chain, stamp)),
    );

    expect((await fold().read(ALL)).rows).toEqual([]);
    expect(allTimeUsageByProvider()).toEqual({});
  });

  it("returns only the hours a range covers, cutting a session in two", async () => {
    writeSession(SESSION, [
      assistantLine("a", "2026-07-02T09:10:00.000Z", "codex", "gpt-placeholder", { input: 1 }),
      assistantLine("b", "2026-07-02T10:10:00.000Z", "codex", "gpt-placeholder", { input: 2 }),
      assistantLine("c", "2026-07-02T11:10:00.000Z", "codex", "gpt-placeholder", { input: 4 }),
    ]);
    const history = fold();

    const early = await history.read({
      since: Date.parse("2026-07-02T09:00:00Z"),
      until: Date.parse("2026-07-02T10:30:00Z"),
    });
    const late = await history.read({
      since: Date.parse("2026-07-02T10:30:00Z"),
      until: Date.parse("2026-07-02T12:00:00Z"),
    });

    expect(early.rows.map((row) => [row.hourStart, row.tokens.input])).toEqual([
      ["2026-07-02T09:00:00.000Z", 1],
      ["2026-07-02T10:00:00.000Z", 2],
    ]);
    expect(late.rows.map((row) => [row.hourStart, row.tokens.input])).toEqual([
      ["2026-07-02T11:00:00.000Z", 4],
    ]);
  });

  it("folds only the bytes appended since the last call", async () => {
    const path = writeSession(SESSION, [
      assistantLine("a", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", { input: 1 }),
    ]);
    writeSession(OTHER, [
      assistantLine("o", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", { input: 100 }),
    ]);
    const history = fold();
    await history.read(ALL);
    const foldedBytes = statSync(path).size;
    appendFileSync(
      path,
      `${assistantLine("b", "2026-07-02T10:30:00.000Z", "codex", "gpt-placeholder", { input: 2 })}\n`,
    );

    const { scanned, result } = await withScanOffsets(() => history.read(ALL));

    expect(scanned).toEqual([[path, foldedBytes]]);
    const { rows } = result;
    expect(rows.map((row) => [row.sessionId, row.tokens.input])).toEqual([
      [SESSION, 3],
      [OTHER, 100],
    ]);
  });

  it("folds a file again from its start once it was cut or rewritten", async () => {
    const first = assistantLine("a", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", {
      input: 1,
    });
    const second = assistantLine("b", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", {
      input: 2,
    });
    writeSession(SESSION, [first, second]);
    const history = fold();
    expect((await history.read(ALL)).rows[0]?.tokens.input).toBe(3);

    writeSession(SESSION, [first]);
    expect((await history.read(ALL)).rows[0]?.tokens.input).toBe(1);

    const replaced = assistantLine("c", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", {
      input: 40,
    });
    writeSession(SESSION, [replaced, second, second]);
    expect((await history.read(ALL)).rows[0]?.tokens.input).toBe(42);
  });

  it("keeps its fold across processes in its own cache file", async () => {
    writeSession(SESSION, [
      assistantLine("a", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", { input: 1 }),
    ]);
    await fold().read(ALL);

    const { scanned, result } = await withScanOffsets(() => fold().read(ALL));

    expect(scanned).toEqual([]);
    expect(result.rows[0]?.tokens.input).toBe(1);
  });

  it("answers with what it has while a fold is still running", async () => {
    writeSession(SESSION, [
      assistantLine("a", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", { input: 1 }),
    ]);
    writeSession(OTHER, [
      assistantLine("o", "2026-07-02T10:00:00.000Z", "codex", "gpt-placeholder", { input: 100 }),
    ]);
    const history = new UsageHistoryFold(() => Promise.resolve());

    const first = await history.read(ALL);
    await history.settled();
    const second = await history.read(ALL);

    expect(first.complete).toBe(false);
    expect(first.rows.length).toBeLessThan(2);
    expect(second.complete).toBe(true);
    expect(second.rows.map((row) => row.tokens.input).sort()).toEqual([1, 100]);
  });
});

async function withScanOffsets<T>(
  run: () => Promise<T>,
): Promise<{ scanned: [string, number][]; result: T }> {
  const original = scan.usageLineChunks;
  const scanned: [string, number][] = [];
  const spy = spyOn(scan, "usageLineChunks").mockImplementation((path, from = 0) => {
    scanned.push([path, from]);
    return original(path, from);
  });
  try {
    return { scanned, result: await run() };
  } finally {
    spy.mockRestore();
  }
}
