import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as reader from "@/engine/session/record/index.ts";
import * as files from "@/engine/session/usage/own-spend-files.ts";
import * as scan from "@/engine/session/usage/scan.ts";
import {
  allTimeUsageByProvider,
  allTimeUsageByProviderAsync,
  TAIL_UUID_WINDOW,
  usageByProviderFromRecords,
} from "@/engine/session/usage/store.ts";
import { statsCachePath } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const usage = {
  type: "usage",
  ts: "2026-07-02T10:00:02.000Z",
  provider: "anthropic",
  model: "claude-3-5-sonnet",
  session_id: "s1",
  request_count: 1,
  input_tokens: 500,
  output_tokens: 100,
  thought_tokens: 0,
  cache_creation_input_tokens: 0,
  cache_read_input_tokens: 0,
} satisfies reader.UsageRecord;

function jsonl(...lines: unknown[]): string {
  return lines.map((line) => `${JSON.stringify(line)}\n`).join("");
}

function expectCheckpoint(foldedBytes: number, tailUuids: string[]): void {
  const cache: unknown = JSON.parse(readFileSync(statsCachePath(), "utf8"));
  expect(cache).toMatchObject({ sessions: { s1: { foldedBytes, tailUuids } } });
}

describe("all-time usage from session files", () => {
  const base = join(
    tmpdir(),
    `otherside-usage-store-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  const configDir = join(base, "config");
  const ephemeralDir = join(base, "ephemeral");
  const projectDir = join(configDir, "projects", "test-project");
  const path = join(projectDir, "s1.jsonl");
  let savedConfigDir: string | undefined;
  let savedEphemeral: string | undefined;

  beforeEach(() => {
    savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    savedEphemeral = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = ephemeralDir;
    removeScratch(base);
    mkdirSync(ephemeralDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(path, jsonl({ ...usage, uuid: "u-all-time-1" }));
  });

  afterEach(() => {
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedEphemeral === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
    else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = savedEphemeral;
    removeScratch(base);
  });

  it("async and sync fold the same provider totals from session files", async () => {
    const syncTotals = allTimeUsageByProvider();
    // Wipe the stats cache so the async path re-folds rather than reading the
    // cache the sync path just wrote (still same end result either way, but
    // this exercises the fold path in both variants).
    removeScratch(join(configDir, "usage"));
    const asyncTotals = await allTimeUsageByProviderAsync();
    expect(asyncTotals).toEqual(syncTotals);
    expect(syncTotals.anthropic?.inputTokens).toBe(500);
    expect(syncTotals.anthropic?.outputTokens).toBe(100);
  });

  it("paces collection by newly completed bytes, not the saved offset or file size", () => {
    const budget = 128 * 1024 * 1024;
    const file = { id: "s1", path, size: budget, mtime: 1 };
    const listing = spyOn(files, "ownSpendSessionFiles").mockReturnValue([file]);
    const chunks = spyOn(scan, "usageLineChunks").mockImplementation(function* (_, from = 0) {
      yield { lines: [], endOffset: from + (file.size - from) / 2 };
      yield { lines: [], endOffset: file.size };
    });
    const gc = spyOn(Bun, "gc").mockImplementation(() => {});
    try {
      allTimeUsageByProvider();
      expect(gc).toHaveBeenCalledTimes(1);
      expect(gc).toHaveBeenCalledWith(true);

      file.size += 100;
      file.mtime += 1;
      allTimeUsageByProvider();
      expect(chunks).toHaveBeenLastCalledWith(path, budget);
      expect(gc).toHaveBeenCalledTimes(1);
    } finally {
      gc.mockRestore();
      chunks.mockRestore();
      listing.mockRestore();
    }
  });

  it("deduplicates across distant chunks but checkpoints only the last contributing UUIDs", () => {
    const first = { ...usage, uuid: "first" };
    const tail = Array.from({ length: TAIL_UUID_WINDOW }, (_, i) => ({ ...usage, uuid: `u${i}` }));
    const recovered = { ...usage, uuid: "retry", model: "last", input_tokens: 9 };
    const chunkOfText = "x".repeat(4 * 1024 * 1024);
    writeFileSync(path, jsonl(first, { ...recovered, provider: "unknown" }, ...tail));
    appendFileSync(path, jsonl({ type: "user", content: chunkOfText }));
    appendFileSync(path, jsonl({ ...recovered, padding: chunkOfText }, first));
    utimesSync(path, 1, 1);

    const accepted = [first, ...tail, recovered];
    expect(allTimeUsageByProvider()).toEqual(usageByProviderFromRecords(accepted));
    const uuids = accepted.map((record) => record.uuid);
    expectCheckpoint(statSync(path).size, uuids.slice(-TAIL_UUID_WINDOW));

    // Only the saved window seeds a new scan; the first UUID has aged out.
    appendFileSync(path, jsonl(recovered, first));
    expect(allTimeUsageByProvider()).toEqual(usageByProviderFromRecords([...accepted, first]));
    expectCheckpoint(statSync(path).size, [...uuids, first.uuid].slice(-TAIL_UUID_WINDOW));
  });

  it("counts every contributing record in a line before skipping duplicate lines", () => {
    const line = { ...usage, uuid: "batch" };
    writeFileSync(path, jsonl(line, line));
    const second = { ...usage, model: "second", input_tokens: 7 };
    const spy = spyOn(reader, "recordsFromParsedLine").mockReturnValue([
      usage,
      { ...usage, carried: true },
      second,
    ]);
    try {
      expect(allTimeUsageByProvider()).toEqual(usageByProviderFromRecords([usage, second]));
      expectCheckpoint(statSync(path).size, ["batch", "batch"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("resumes at the last complete byte and matches a cold fold after an append", async () => {
    const first = { ...usage, uuid: "base", rollup: true, request_count: 3 };
    const agent = { ...usage, isSidechain: true, provider: "codex", model: "agent" };
    const envelope = { type: "system", uuid: "fork", _os: agent };
    const complete = jsonl(first, {
      type: "system",
      subtype: "compact_boundary",
      summary: "résumé",
    });
    writeFileSync(path, complete + JSON.stringify(envelope));
    utimesSync(path, 1, 1);

    expect(allTimeUsageByProvider()).toEqual(usageByProviderFromRecords([first]));
    expectCheckpoint(Buffer.byteLength(complete), ["base"]);

    appendFileSync(path, `\n${jsonl(first, envelope, usage, usage)}`);
    const incremental = await allTimeUsageByProviderAsync();
    expect(incremental).toEqual(usageByProviderFromRecords([first, agent, usage, usage]));
    expectCheckpoint(statSync(path).size, ["base", "fork"]);
    rmSync(statsCachePath());
    expect(allTimeUsageByProvider()).toEqual(incremental);
  });

  it("discards both cached spend and UUIDs when the file shrinks below the checkpoint", () => {
    const first = { ...usage, uuid: "same" };
    writeFileSync(path, jsonl(first, usage));
    utimesSync(path, 1, 1);
    expect(allTimeUsageByProvider().anthropic?.requestCount).toBe(2);

    const replacement = { ...first, input_tokens: 7 };
    writeFileSync(path, jsonl(replacement));
    expect(allTimeUsageByProvider()).toEqual(usageByProviderFromRecords([replacement]));
    expectCheckpoint(statSync(path).size, ["same"]);
  });

  it("folds an older release's summed stamp again instead of keeping its cached total", () => {
    const sessionPath = join(projectDir, "s2.jsonl");
    writeFileSync(
      sessionPath,
      `${JSON.stringify({
        type: "assistant",
        uuid: "old-gemini-turn",
        parentUuid: null,
        timestamp: "2026-10-13T07:41:35.118Z",
        sessionId: "s2",
        version: "1.1.0",
        message: {
          role: "assistant",
          model: "gemini-4-hydrogen",
          content: [{ type: "text", text: "answer" }],
          usage: {
            input_tokens: 478_023,
            output_tokens: 119,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 591_387,
          },
        },
        _os: {
          route: { provider: "antigravity", model: "gemini-4-hydrogen" },
          provider: "antigravity",
          model: "gemini-4-hydrogen",
          requestCount: 1,
        },
      })}\n`,
      "utf8",
    );
    // A cache from before the reader corrected such stamps, still matching the file.
    const stale = {
      version: 3,
      updatedAt: "2026-10-13T08:00:00.000Z",
      sessions: {
        s2: {
          mtime: statSync(sessionPath).mtimeMs,
          foldedBytes: statSync(sessionPath).size,
          tailUuids: ["old-gemini-turn"],
          usage: {
            antigravity: {
              requestCount: 1,
              inputTokens: 478_023,
              outputTokens: 119,
              thoughtTokens: 0,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 591_387,
            },
          },
        },
      },
    };
    mkdirSync(dirname(statsCachePath()), { recursive: true });
    writeFileSync(statsCachePath(), JSON.stringify(stale), "utf8");

    const totals = allTimeUsageByProvider();

    expect(totals.antigravity?.inputTokens).toBe(0);
    expect(totals.antigravity?.cacheReadInputTokens).toBe(591_387);
  });
});
