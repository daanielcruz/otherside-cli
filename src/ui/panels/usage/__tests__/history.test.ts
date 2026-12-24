import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { UsageHistoryRow } from "@/engine/session/usage/history.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { dispatch } from "@/store/app-store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import {
  stepUsagePeriod,
  summarizeUsageHistory,
  usageHistoryRange,
  usagePeriod,
} from "@/ui/panels/usage/history.ts";
import { createUsagePanel } from "@/ui/panels/usage/string-view.ts";

registerAllProviders();

const HOUR_MS = 3_600_000;
const savedTimeZone = process.env.TZ;

beforeAll(() => {
  process.env.TZ = "America/Sao_Paulo";
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: {
      provider: "deepseek",
      model: "deepseek-chat",
      effort: null,
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
      ultracode: false,
    },
  });
});

afterAll(() => {
  if (savedTimeZone === undefined) delete process.env.TZ;
  else process.env.TZ = savedTimeZone;
});

function row(hourStart: string, overrides: Partial<UsageHistoryRow> = {}): UsageHistoryRow {
  return {
    hourStart,
    provider: "deepseek",
    providerName: "DeepSeek",
    model: "deepseek-chat",
    sessionId: "session-placeholder",
    requests: 1,
    tokens: { input: 100, cacheRead: 10, cacheWrite: 0, output: 20, reasoning: 0 },
    costUsd: 0.5,
    ...overrides,
  };
}

describe("usage history summary", () => {
  // 2026-07-02 01:30 local (UTC-3) is 04:30 UTC.
  const now = Date.parse("2026-07-02T04:30:00.000Z");

  it("counts an hour on the local day it starts in", () => {
    const summary = summarizeUsageHistory(
      [
        row("2026-07-02T02:00:00.000Z"),
        row("2026-07-02T03:00:00.000Z"),
        row("2026-07-02T04:00:00.000Z", { costUsd: 0.25 }),
      ],
      usagePeriod("week"),
      now,
    );

    expect(summary.days.map((day) => [new Date(day.dayStartMs).getDate(), day.requests])).toEqual([
      [2, 2],
      [1, 1],
    ]);
    expect(summary.totals).toMatchObject({ requests: 3, costUsd: 1.25, unpriced: false });
  });

  it("keeps today to the local day and asks for the hour holding its midnight", () => {
    const range = usageHistoryRange(usagePeriod("today"), now);
    expect(new Date(range.since).toISOString()).toBe("2026-07-02T03:00:00.000Z");
    expect(new Date(range.until).toISOString()).toBe("2026-07-02T05:00:00.000Z");

    const summary = summarizeUsageHistory(
      [row("2026-07-02T02:00:00.000Z"), row("2026-07-02T03:00:00.000Z")],
      usagePeriod("today"),
      now,
    );
    expect(summary.totals.requests).toBe(1);
  });

  it("groups by model and never prices a model the agent has no price for", () => {
    const summary = summarizeUsageHistory(
      [
        row("2026-07-02T03:00:00.000Z"),
        row("2026-07-02T03:00:00.000Z", {
          provider: "anthropic",
          providerName: "Anthropic",
          model: "claude-placeholder",
          tokens: { input: 900, cacheRead: 0, cacheWrite: 50, output: 90, reasoning: 0 },
          costUsd: null,
        }),
        row("2026-07-02T04:00:00.000Z", { sessionId: "other-placeholder" }),
      ],
      usagePeriod("today"),
      now,
    );

    expect(summary.models).toEqual([
      expect.objectContaining({ model: "claude-placeholder", requests: 1, costUsd: null }),
      expect.objectContaining({ model: "deepseek-chat", requests: 2, costUsd: 1 }),
    ]);
    expect(summary.totals).toMatchObject({ requests: 3, costUsd: 1, unpriced: true });
  });

  it("steps through the periods in order and wraps", () => {
    expect(stepUsagePeriod("today", 1)).toBe("week");
    expect(stepUsagePeriod("month", 1)).toBe("today");
    expect(stepUsagePeriod("today", -1)).toBe("month");
  });
});

const key = (name: string): KeyEventData => ({
  kind: "key",
  fn: false,
  name,
  ctrl: false,
  meta: false,
  shift: false,
  option: false,
  super: false,
  sequence: undefined,
  raw: undefined,
  isPasted: false,
});

describe("usage panel history tab", () => {
  let projectDir: string;

  beforeEach(() => {
    const config = process.env.OTHERSIDE_CONFIG_DIR;
    if (!config) throw new Error("The suite runs with an isolated config directory.");
    removeScratch(join(config, "usage"));
    projectDir = join(config, "projects", "-placeholder-project");
    removeScratch(projectDir);
    mkdirSync(projectDir, { recursive: true });
  });

  /** History is the last tab, so left from General wraps to it. */
  async function openHistory(): Promise<{ lines: () => string[]; press: (name: string) => void }> {
    const panel = createUsagePanel(() => {});
    panel.mount?.({ requestRender: () => {}, terminalRows: () => 60 } as never);
    panel.handleKey(key("left"));
    await Bun.sleep(400);
    return {
      lines: () => panel.render(110).map(stripAnsi),
      press: (name) => panel.handleKey(key(name)),
    };
  }

  it("says when the period recorded no usage", async () => {
    const view = await openHistory();
    const text = view.lines().join("\n");
    expect(text).toContain("Period                Today");
    expect(text).toContain("No usage recorded in this period.");
  });

  it("labels every number and steps the period from its row", async () => {
    const at = new Date(Date.now() - 2 * 24 * HOUR_MS).toISOString();
    writeFileSync(
      join(projectDir, "00000000-0000-4000-8000-000000000001.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        uuid: "line-1",
        parentUuid: null,
        timestamp: at,
        sessionId: "00000000-0000-4000-8000-000000000001",
        version: "1.3.0",
        message: {
          role: "assistant",
          model: "deepseek-chat",
          content: [{ type: "text", text: "answer" }],
          usage: {
            input_tokens: 1000,
            output_tokens: 200,
            cache_read_input_tokens: 3000,
            cache_creation_input_tokens: 0,
          },
        },
        _os: {
          route: { provider: "deepseek", model: "deepseek-chat" },
          provider: "deepseek",
          model: "deepseek-chat",
          requestCount: 1,
        },
      })}\n`,
    );
    const view = await openHistory();
    expect(view.lines().join("\n")).toContain("No usage recorded in this period.");

    view.press("down");
    view.press("right");
    await Bun.sleep(400);
    const text = view.lines().join("\n");

    expect(text).toContain("❯ Period                ‹ 7 days ›");
    expect(text).toContain("Requests              1");
    expect(text).toContain("Input tokens          1,000");
    expect(text).toContain("Cache read tokens     3,000");
    expect(text).toContain("DeepSeek deepseek-chat");
    expect(text).toContain("1 request · 1,000 input · 200 output · 3,000 cached · cost ");
    expect(text).toContain("By day");
    expect(text).toContain("Enter/Space to change · ↑ to tabs");
  });
});
