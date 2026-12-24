import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearRoutingUsage,
  clearUsageLimits,
  getRoutingUsage,
  stopUsageSweepTimerForTests,
  warningForProvider,
} from "@/engine/session/usage/limits.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { applyZaiQuotaWarning, fetchZaiUsage, parseZaiUsagePayload } from "../usage.ts";

let configDir: string;
let originalConfigDir: string | undefined;
const originalFetch = global.fetch;

describe("zai usage", () => {
  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "glm-usage-test-"));
    originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    await saveFor("zai", { zcodeJwtToken: "jwt.usage", apiKey: "ak-test.sk-test" });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    if (originalConfigDir === undefined) {
      delete process.env.OTHERSIDE_CONFIG_DIR;
    } else {
      process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
    }
    removeScratch(configDir);
    clearRoutingUsage("zai");
    clearUsageLimits();
    stopUsageSweepTimerForTests();
  });

  it("fetches Z.AI monitor quota with the project API key", async () => {
    let seenUrl = "";
    let seenInit: RequestInit | undefined;
    global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenInit = init;
      return Promise.resolve(new Response(JSON.stringify({ code: 200, data: { limits: [] } })));
    }) as unknown as typeof fetch;

    await expect(fetchZaiUsage()).resolves.toBeNull();

    expect(seenUrl).toBe("https://api.z.ai/api/monitor/usage/quota/limit");
    expect(seenInit?.method).toBe("GET");
    expect(seenInit?.body).toBeUndefined();
    expect(seenInit?.headers).toEqual({ authorization: "ak-test.sk-test" });
  });

  it("accepts Z.AI's code 0 success envelope", async () => {
    global.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ code: 0, success: true, data: { limits: [] } })),
      ),
    ) as unknown as typeof fetch;

    await expect(fetchZaiUsage()).resolves.toBeNull();
  });

  it("throws on body-level Z.AI monitor errors", async () => {
    global.fetch = mock(() =>
      Promise.resolve(
        new Response(JSON.stringify({ code: 500, msg: "quota unavailable", success: false }), {
          status: 200,
        }),
      ),
    ) as unknown as typeof fetch;

    await expect(fetchZaiUsage()).rejects.toThrow("zai usage 500: quota unavailable");
  });

  it("parses Z.AI monitor quota limits into quota windows", () => {
    expect(
      parseZaiUsagePayload({
        code: 200,
        data: {
          level: "max",
          limits: [
            {
              type: "TOKENS_LIMIT",
              unit: 3,
              number: 5,
              percentage: 3,
              nextResetTime: 1_783_153_005_847,
            },
            {
              type: "TOKENS_LIMIT",
              unit: 6,
              number: 1,
              percentage: 39,
              nextResetTime: 1_783_502_363_988,
            },
            {
              type: "TIME_LIMIT",
              unit: 5,
              number: 1,
              usage: 4_000,
              currentValue: 118,
              percentage: 2,
              nextResetTime: 1_784_279_963_990,
            },
          ],
        },
      }),
    ).toEqual({
      level: "GLM Coding Max",
      windows: [
        {
          label: "5-hour prompt pool",
          limit: { utilization: 3, resetsAt: "2026-07-04T08:16:45.847Z" },
          detail: undefined,
        },
        {
          label: "Weekly quota",
          limit: { utilization: 39, resetsAt: "2026-07-08T09:19:23.988Z" },
          detail: undefined,
        },
        {
          label: "MCP quota",
          limit: { utilization: (118 / 4_000) * 100, resetsAt: "2026-07-17T09:19:23.990Z" },
          detail: "118 / 4,000 calls",
        },
      ],
    });
  });

  it("derives CREDIT_LIMIT 5-hour and weekly bars from coherent currentValue/usage counters without false 99% warnings", () => {
    const fiveHourReset = Date.now() + 3_600_000;
    const weeklyReset = Date.now() + 86_400_000;
    const usage = parseZaiUsagePayload({
      code: 200,
      data: {
        level: "pro",
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            currentValue: 91,
            usage: 12_000,
            percentage: 1,
            nextResetTime: fiveHourReset,
          },
          {
            type: "CREDIT_LIMIT",
            unit: 6,
            number: 1,
            currentValue: 91,
            usage: 60_000,
            percentage: 1,
            nextResetTime: weeklyReset,
          },
        ],
      },
    });

    expect(usage).toEqual({
      level: "GLM Coding Pro",
      windows: [
        {
          label: "5-hour quota",
          limit: {
            utilization: (91 / 12_000) * 100,
            resetsAt: new Date(fiveHourReset).toISOString(),
          },
          detail: "91 / 12,000 credits",
        },
        {
          label: "Weekly quota",
          limit: {
            utilization: (91 / 60_000) * 100,
            resetsAt: new Date(weeklyReset).toISOString(),
          },
          detail: "91 / 60,000 credits",
        },
      ],
    });

    applyZaiQuotaWarning(usage);
    expect(warningForProvider("zai")).toBeNull();
    expect(getRoutingUsage("zai")?.utilizationPct).toBe((91 / 12_000) * 100);
    expect(getRoutingUsage("zai")?.balanceStatus).not.toBe("exhausted");
  });

  it("uses reported utilization when counters are unavailable and clamps overspent counters", () => {
    const usage = parseZaiUsagePayload({
      code: 200,
      data: {
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            currentValue: 50,
            usage: 0,
            percentage: 80,
          },
          {
            type: "CREDIT_LIMIT",
            unit: 6,
            number: 1,
            currentValue: 200,
            usage: 100,
            percentage: 75,
          },
          {
            type: "TOKENS_LIMIT",
            remaining: 150,
            number: 200,
          },
          {
            type: "CREDIT_LIMIT",
            currentValue: -5,
            usage: 1_000,
          },
        ],
      },
    });

    expect(usage).toEqual({
      level: null,
      windows: [
        {
          label: "5-hour quota",
          limit: { utilization: 80, resetsAt: null },
          detail: undefined,
        },
        {
          label: "Weekly quota",
          limit: { utilization: 100, resetsAt: null },
          detail: "200 / 100 credits",
        },
        {
          label: "Token quota",
          limit: { utilization: 25, resetsAt: null },
          detail: undefined,
        },
      ],
    });
  });

  it.each([0, 1, 100])("treats percentage %d as consumed quota", (percentage) => {
    const usage = parseZaiUsagePayload({
      data: { limits: [{ type: "CREDIT_LIMIT", percentage }] },
    });

    expect(usage?.windows).toEqual([
      {
        label: "Credit quota",
        limit: { utilization: percentage, resetsAt: null },
        detail: undefined,
      },
    ]);
  });

  it("derives consumed credits from remaining balance before the rounded percentage", () => {
    const usage = parseZaiUsagePayload({
      data: {
        limits: [
          {
            type: "CREDIT_LIMIT",
            unit: 3,
            number: 5,
            remaining: 11_909,
            usage: 12_000,
            percentage: 99,
          },
        ],
      },
    });

    expect(usage?.windows).toEqual([
      {
        label: "5-hour quota",
        limit: { utilization: (91 / 12_000) * 100, resetsAt: null },
        detail: "91 / 12,000 credits",
      },
    ]);
    applyZaiQuotaWarning(usage);
    expect(warningForProvider("zai")).toBeNull();
    expect(getRoutingUsage("zai")?.balanceStatus).not.toBe("exhausted");
  });

  it("preserves an explicit zero counter over a conflicting percentage", () => {
    const usage = parseZaiUsagePayload({
      data: {
        limits: [{ type: "CREDIT_LIMIT", currentValue: 0, usage: 12_000, percentage: 100 }],
      },
    });

    expect(usage?.windows[0]?.limit.utilization).toBe(0);
    expect(usage?.windows[0]?.detail).toBe("0 / 12,000 credits");
    applyZaiQuotaWarning(usage);
    expect(getRoutingUsage("zai")?.balanceStatus).not.toBe("exhausted");
  });

  it("keeps overspent credits exhausted despite a lower reported percentage", () => {
    const usage = parseZaiUsagePayload({
      data: {
        limits: [{ type: "CREDIT_LIMIT", currentValue: 200, usage: 100, percentage: 75 }],
      },
    });

    expect(usage?.windows[0]?.limit.utilization).toBe(100);
    applyZaiQuotaWarning(usage);
    expect(getRoutingUsage("zai")?.balanceStatus).toBe("exhausted");
  });

  it("parses explicit exhaustion and routes it through the quota gate", () => {
    const usage = parseZaiUsagePayload({
      code: 200,
      data: {
        limits: [
          {
            type: "TOKENS_LIMIT",
            unit: 3,
            number: 5,
            percentage: 100,
          },
        ],
      },
    });

    expect(usage?.windows[0]?.limit.utilization).toBe(100);
    applyZaiQuotaWarning(usage);
    expect(getRoutingUsage("zai")?.balanceStatus).toBe("exhausted");
  });

  it("fails closed on missing and malformed limit fields", () => {
    expect(parseZaiUsagePayload(null)).toBeNull();
    expect(parseZaiUsagePayload({})).toBeNull();
    expect(parseZaiUsagePayload({ data: { limits: {} } })).toBeNull();
    expect(
      parseZaiUsagePayload({
        data: {
          limits: [null, "invalid", { type: "TOKENS_LIMIT" }, { percentage: "100" }],
        },
      }),
    ).toBeNull();
  });

  it("leaves reset timestamps null when epoch milliseconds are invalid", () => {
    expect(
      parseZaiUsagePayload({
        data: {
          limits: [
            { type: "TOKENS_LIMIT", percentage: 50, nextResetTime: Number.MAX_VALUE },
            { type: "TIME_LIMIT", percentage: 25, nextResetTime: -1 },
          ],
        },
      })?.windows.map((window) => window.limit.resetsAt),
    ).toEqual([null, null]);
  });
});
