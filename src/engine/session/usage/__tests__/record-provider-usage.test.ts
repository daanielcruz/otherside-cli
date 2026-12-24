import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { lineToRecords, Session } from "@/engine/session/record/index.ts";
import type { UsageByProvider } from "@/engine/session/usage/provider.ts";
import { createRecordProviderUsage } from "@/engine/session/usage/record-provider-usage.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const SESSION = "55555555-5555-4555-8555-555555555555";

let root: string;
let savedConfigDir: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "otherside-record-usage-"));
  savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
  removeScratch(root);
});

function fixture() {
  const session = new Session(SESSION, join(root, "workspace"));
  const live: { session: UsageByProvider; allTime: UsageByProvider } = {
    session: {},
    allTime: {},
  };
  const record = createRecordProviderUsage({
    session,
    setMainTokenTotals: () => {},
    setMainLastContext: () => {},
    setContextWarningSuppressed: () => {},
    setUsageByProvider: (update) => {
      live.session = update(live.session);
    },
    setOfflineUsageByProvider: (update) => {
      live.allTime = update(live.allTime);
    },
  });
  return { session, live, record, file: sessionPathForCwd(session.storageCwd, SESSION) };
}

async function settledWrites(): Promise<void> {
  await Bun.sleep(50);
}

describe("live usage counters in the terminal", () => {
  test("count a delegated agent's request without writing it again", async () => {
    const { session, live, record, file } = fixture();

    record("deepseek", "deepseek-chat", 100, 20, 0, 0, 5, { isFork: true });
    await settledWrites();

    expect(existsSync(file)).toBe(false);
    expect(session.usageRecords).toEqual([
      expect.objectContaining({ type: "usage", input_tokens: 100, isSidechain: true }),
    ]);
    expect(live.session.deepseek?.requestCount).toBe(1);
    expect(live.allTime.deepseek?.inputTokens).toBe(100);
  });

  test("write a side question's spend into the session as sidechain spend", async () => {
    const { live, record, file } = fixture();

    record("deepseek", "deepseek-chat", 40, 8, 0, 0, 0, { isSideQuestion: true });
    for (let waited = 0; waited < 200 && !existsSync(file); waited++) await settledWrites();

    const written = readFileSync(file, "utf8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .flatMap(lineToRecords);
    expect(written).toEqual([
      expect.objectContaining({
        type: "usage",
        request_count: 1,
        input_tokens: 40,
        output_tokens: 8,
        isSidechain: true,
      }),
    ]);
    expect(live.allTime.deepseek?.outputTokens).toBe(8);
  });
});
