import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { applyCodexQuotaWarning, type CodexUsage } from "@/engine/providers/codex/usage.ts";
import { writeSharedQuotaRecord } from "@/engine/providers/quota-cache.ts";
import {
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
} from "@/engine/providers/quota-refresh.ts";
import {
  clearRoutingUsage,
  recordServerQuotaRefusal,
  stopUsageSweepTimerForTests,
} from "@/engine/session/usage/limits.ts";
import {
  providerRouteability,
  UNCONFIRMED_QUOTA_OBSERVATION_TTL_MS,
} from "@/engine/session/usage/provider-routeability.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { decideLaunchOnFreshQuota } from "../facts/launch-quota.ts";
import { exhaustedProviderLaunchError } from "../facts/model-pin.ts";

registerAllProviders();

const ACCOUNT = "fixture-account";
const MODEL = "gpt-6-astra";
const HOUR_MS = 60 * 60_000;
const WEEKLY_RESET = new Date(Date.now() + 48 * HOUR_MS).toISOString();
const EXPIRED_READ = "HTTP 401: token_expired";

function weeklyUsage(utilization: number): CodexUsage {
  const spent = utilization >= 100;
  return {
    primary: { utilization, windowMinutes: 7 * 24 * 60, resetsAt: WEEKLY_RESET },
    secondary: null,
    additional: [],
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    planType: "pro",
    rateLimitReachedType: spent ? "rate_limit_reached" : null,
  };
}

/** A usage read another session made, adopted the way every session adopts one. */
function sharedRead(read: { successAgoMs: number; usage: CodexUsage; failedAgoMs?: number }): void {
  const now = Date.now();
  writeSharedQuotaRecord("codex", {
    accountFingerprint: ACCOUNT,
    lastSuccessAtEpochMs: now - read.successAgoMs,
    lastErrorAtEpochMs: read.failedAgoMs === undefined ? null : now - read.failedAgoMs,
    lastError: read.failedAgoMs === undefined ? null : EXPIRED_READ,
    data: read.usage,
  });
}

let reads = 0;

/** The next usage reads the provider answers with: a payload, or a refusal. */
function usageReads(answer: () => CodexUsage): void {
  setQuotaRefresherForTests("codex", {
    fetch: async () => {
      reads += 1;
      return answer();
    },
    apply: (data) => applyCodexQuotaWarning(data as CodexUsage | null),
  });
}

function launchRefusal(signal?: AbortSignal): Promise<string | null> {
  return decideLaunchOnFreshQuota(
    () => exhaustedProviderLaunchError("codex", "codex", MODEL),
    signal,
  );
}

/** Usage reads that never answer until released. */
function hangingReads(): { release: () => Promise<void> } {
  const answer = Promise.withResolvers<CodexUsage>();
  setQuotaRefresherForTests("codex", {
    fetch: () => {
      reads += 1;
      return answer.promise;
    },
    apply: (data) => applyCodexQuotaWarning(data as CodexUsage | null),
  });
  return {
    release: async () => {
      answer.resolve(weeklyUsage(100));
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

/**
 * Runs a decision on a fake clock that moves to its next timer whenever the
 * decision has gone as far as it can; "pending" when it never settles.
 */
async function settleOnFakeClock<T>(run: () => Promise<T>): Promise<T | "pending"> {
  jest.useFakeTimers();
  try {
    let settled = false;
    const outcome = run();
    const settle = (): void => {
      settled = true;
    };
    outcome.then(settle, settle);
    for (let step = 0; step < 50 && !settled; step += 1) {
      for (let turn = 0; turn < 10 && !settled; turn += 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      if (!settled && jest.getTimerCount() > 0) jest.advanceTimersToNextTimer();
    }
    return settled ? await outcome : "pending";
  } finally {
    jest.useRealTimers();
  }
}

let root: string;
let previousConfig: string | undefined;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "launch-quota-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  reads = 0;
  resetQuotaRefreshMetaForTests();
  clearRoutingUsage();
  await saveFor("codex", {
    accessToken: "fixture-access",
    refreshToken: "fixture-refresh",
    accountId: ACCOUNT,
    expiresAt: Date.now() + 24 * HOUR_MS,
  });
});

afterEach(() => {
  setQuotaRefresherForTests("codex", null);
  resetQuotaRefreshMetaForTests();
  clearRoutingUsage();
  stopUsageSweepTimerForTests();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("a quota snapshot every later read failed to confirm", () => {
  it("does not refuse a launch when the last success is hours old and later reads failed", () => {
    usageReads(() => {
      throw new Error(EXPIRED_READ);
    });
    sharedRead({ successAgoMs: 3 * HOUR_MS, usage: weeklyUsage(100), failedAgoMs: 20 * 60_000 });

    expect(exhaustedProviderLaunchError("codex", "codex", MODEL)).toBeNull();
  });

  it("routes as unknown, not as exhausted", () => {
    usageReads(() => weeklyUsage(100));
    sharedRead({ successAgoMs: 3 * HOUR_MS, usage: weeklyUsage(100), failedAgoMs: 20 * 60_000 });

    const routeability = providerRouteability("codex", undefined, MODEL);
    expect(routeability.quotaBlocked).toBe(false);
    expect(routeability.routing.state.trackingStatus).toBe("unknown");
  });

  it("still refuses while the exhausted read is younger than the freshness bound", () => {
    usageReads(() => weeklyUsage(100));
    sharedRead({
      successAgoMs: UNCONFIRMED_QUOTA_OBSERVATION_TTL_MS - 60_000,
      usage: weeklyUsage(100),
      failedAgoMs: 30_000,
    });

    expect(exhaustedProviderLaunchError("codex", "codex", MODEL)).toContain("QuotaExhaustedError");
  });
});

describe("decideLaunchOnFreshQuota", () => {
  it("lets the launch through when the forced read shows the window back at 0%", async () => {
    usageReads(() => weeklyUsage(0));
    sharedRead({ successAgoMs: 10 * 60_000, usage: weeklyUsage(100) });

    expect(await launchRefusal()).toBeNull();
    expect(reads).toBe(1);
  });

  it("refuses when the forced fresh read confirms the window at 100%", async () => {
    usageReads(() => weeklyUsage(100));
    sharedRead({ successAgoMs: 10 * 60_000, usage: weeklyUsage(100) });

    expect(await launchRefusal()).toContain("QuotaExhaustedError");
    expect(reads).toBe(1);
  });

  it("decides on a read made moments ago without reading again", async () => {
    usageReads(() => weeklyUsage(0));
    sharedRead({ successAgoMs: 5_000, usage: weeklyUsage(100) });

    expect(await launchRefusal()).toContain("QuotaExhaustedError");
    expect(reads).toBe(0);
  });

  it("keeps the exhaustion a refused request reported when the forced read fails", async () => {
    usageReads(() => {
      throw new Error(EXPIRED_READ);
    });
    applyCodexQuotaWarning(weeklyUsage(100));

    expect(await launchRefusal()).toContain("QuotaExhaustedError");
    expect(reads).toBe(1);
  });

  it("does not read again for a launch refused within the failure cooldown of a failed read", async () => {
    usageReads(() => {
      throw new Error(EXPIRED_READ);
    });
    applyCodexQuotaWarning(weeklyUsage(100));

    expect(await launchRefusal()).toContain("QuotaExhaustedError");
    expect(await launchRefusal()).toContain("QuotaExhaustedError");
    expect(reads).toBe(1);
  });

  it("reads nothing when the cached state lets the launch through", async () => {
    usageReads(() => weeklyUsage(100));
    sharedRead({ successAgoMs: 10 * 60_000, usage: weeklyUsage(40) });

    expect(await launchRefusal()).toBeNull();
    expect(reads).toBe(0);
  });
});

describe("a quota refusal the server gave a model request", () => {
  it("keeps refusing launches until its reset, though every later usage read failed", async () => {
    usageReads(() => {
      throw new Error(EXPIRED_READ);
    });
    recordServerQuotaRefusal(
      { provider: "codex", model: MODEL },
      Date.now() + 48 * HOUR_MS,
      Date.now() - 3 * HOUR_MS,
    );
    sharedRead({ successAgoMs: 4 * HOUR_MS, usage: weeklyUsage(40), failedAgoMs: 20 * 60_000 });

    expect(exhaustedProviderLaunchError("codex", "codex", MODEL)).toContain("QuotaExhaustedError");
    expect(await launchRefusal()).toContain("QuotaExhaustedError");
  });
});

describe("a launch whose forced usage read does not answer", () => {
  it("is decided on the cached state, as unconfirmed, once one usage read's time has passed", async () => {
    const pending = hangingReads();
    sharedRead({ successAgoMs: 3 * HOUR_MS, usage: weeklyUsage(100) });
    try {
      expect(await settleOnFakeClock(() => launchRefusal())).toBeNull();
    } finally {
      await pending.release();
    }
  });

  it("is decided at once on the cached state when the launch is cancelled", async () => {
    const pending = hangingReads();
    sharedRead({ successAgoMs: 10 * 60_000, usage: weeklyUsage(100) });
    const launch = new AbortController();
    try {
      const decision = settleOnFakeClock(() => {
        const refusal = launchRefusal(launch.signal);
        launch.abort();
        return refusal;
      });
      expect(await decision).toContain("QuotaExhaustedError");
    } finally {
      await pending.release();
    }
  });
});
