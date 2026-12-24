import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  UsageReset,
  UsageResetCapability,
  UsageResetResult,
  UsageResetStatus,
} from "@/engine/contract/usage-resets.ts";
import { bootstrapLlmApiRegistry } from "@/engine/providers/bootstrap.ts";
import {
  QUOTA_FAILURE_RETRY_COOLDOWN_MS,
  QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS,
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
} from "@/engine/providers/quota-refresh.ts";
import { accountUsage, refreshAccountUsage } from "@/engine/session/usage/account.ts";
import {
  clearRoutingUsage,
  getProviderScopeEntries,
  setProviderQuotaObservation,
  stopUsageSweepTimerForTests,
} from "@/engine/session/usage/limits.ts";
import {
  performReset,
  readResetStatus,
  readResetStatusAtStop,
  resetProviderAtStop,
  resetUsageResetsForTests,
  STOP_READ_INTERVAL_MS,
  setUsageResetsForTests,
  setUsageResetsNowForTests,
  subscribeUsageResets,
  UNCONFIRMED_ATTEMPT_KEPT_MS,
  usageResetsSnapshot,
} from "@/engine/session/usage/resets.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const FIVE_HOUR: UsageReset = {
  id: "fixture-five-hour",
  label: "5-hour reset",
  refills: "5-hour limit",
  left: 2,
  expiresAtEpochMs: Date.parse("2099-03-04T00:00:00.000Z"),
  usable: true,
};
const WEEKLY: UsageReset = {
  id: "fixture-weekly",
  label: "weekly reset",
  refills: "5-hour and weekly limits",
  left: 1,
  usable: false,
  note: "Usable once you reach a limit it refills.",
};
const TWO_KINDS: UsageResetStatus = { available: 3, resets: [FIVE_HOUR, WEEKLY] };

interface FixtureResets {
  capability: UsageResetCapability;
  statusReads: { atLimit: boolean }[];
  performs: { id: string; attempt: string }[];
}

function fixtureResets(
  options: {
    status?: () => Promise<UsageResetStatus | null>;
    perform?: () => Promise<UsageResetResult>;
    ready?: () => boolean;
  } = {},
): FixtureResets {
  const statusReads: { atLimit: boolean }[] = [];
  const performs: { id: string; attempt: string }[] = [];
  const capability: UsageResetCapability = {
    ready: () => options.ready?.() ?? true,
    status: (input) => {
      statusReads.push(input);
      return options.status?.() ?? Promise.resolve(TWO_KINDS);
    },
    perform: (input) => {
      performs.push(input);
      return options.perform?.() ?? Promise.resolve({ outcome: "reset", message: "" });
    },
  };
  setUsageResetsForTests("codex", capability);
  return { capability, statusReads, performs };
}

function signIn(accountId: string, accessToken = "fixture-access"): Promise<void> {
  return saveFor("codex", {
    accessToken,
    refreshToken: "fixture-refresh",
    expiresAt: 4e12,
    accountId,
  });
}

async function codexEntry() {
  const entry = (await accountUsage()).providers.find((provider) => provider.id === "codex");
  if (!entry) throw new Error("Expected a codex entry");
  return entry;
}

function stopAt(provider: string, resetEpochMs: number | null) {
  return {
    kind: "quota_exhausted",
    provider,
    model: "fixture-model",
    resetEpochMs,
    message: "Usage limit reached.",
    reason: "quota",
  } as const;
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

let configDir = "";
let previousConfigDir: string | undefined;
let usageReads = 0;

beforeEach(async () => {
  previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  configDir = await mkdtemp(join(tmpdir(), "otherside-usage-resets-"));
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  bootstrapLlmApiRegistry();
  await signIn("fixture-account");
  usageReads = 0;
  setQuotaRefresherForTests("codex", {
    fetch: async () => {
      usageReads += 1;
      return { fixture: true };
    },
    apply: () => {},
  });
});

afterEach(async () => {
  resetUsageResetsForTests();
  setQuotaRefresherForTests("codex", null);
  resetQuotaRefreshMetaForTests();
  clearRoutingUsage();
  stopUsageSweepTimerForTests();
  if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
  await rm(configDir, { recursive: true, force: true });
});

describe("resets in the account usage snapshot", () => {
  it("carries no resets while the status is unknown", async () => {
    fixtureResets();
    expect(Object.hasOwn(await codexEntry(), "resets")).toBe(false);
  });

  it("neither asks nor shows resets while the sign-in cannot ask", async () => {
    let ready = true;
    const { statusReads } = fixtureResets({ ready: () => ready });
    await readResetStatus("codex", { atLimit: false });
    ready = false;
    expect(Object.hasOwn(await codexEntry(), "resets")).toBe(false);
    expect(await readResetStatus("codex", { atLimit: false })).toBe("skipped");
    expect(statusReads).toHaveLength(1);
  });

  it("says a known zero as zero, with nothing to offer", async () => {
    setUsageResetsNowForTests(() => Date.parse("2099-01-02T03:04:05.000Z"));
    fixtureResets({
      status: async () => ({
        available: 0,
        resets: [WEEKLY],
        renewsAtEpochMs: Date.parse("2099-03-09T00:00:00.000Z"),
      }),
    });
    await readResetStatus("codex", { atLimit: false });
    expect((await codexEntry()).resets).toEqual({
      available: 0,
      offers: [],
      checkedAt: "2099-01-02T03:04:05.000Z",
      renewsAt: "2099-03-09T00:00:00.000Z",
    });
  });

  it("passes ids, order, usability and notes through as the provider gave them", async () => {
    fixtureResets();
    await readResetStatus("codex", { atLimit: false });
    expect((await codexEntry()).resets?.offers).toEqual([
      {
        id: "fixture-five-hour",
        label: "5-hour reset",
        refills: "5-hour limit",
        cost: { kind: "counted" },
        left: 2,
        expiresAt: "2099-03-04T00:00:00.000Z",
        usable: true,
      },
      {
        id: "fixture-weekly",
        label: "weekly reset",
        refills: "5-hour and weekly limits",
        cost: { kind: "counted" },
        left: 1,
        usable: false,
        note: "Usable once you reach a limit it refills.",
      },
    ]);
  });

  it("keeps the last good status when a read fails", async () => {
    let failing = false;
    fixtureResets({
      status: async () => {
        if (failing) throw new Error("fixture status failure");
        return TWO_KINDS;
      },
    });
    await readResetStatus("codex", { atLimit: false });
    failing = true;
    expect(await readResetStatus("codex", { atLimit: false })).toBe("failed");
    expect(usageResetsSnapshot("codex")?.available).toBe(3);
  });

  it("asks once while a read is in flight", async () => {
    let release!: (status: UsageResetStatus) => void;
    const { statusReads } = fixtureResets({
      status: () => new Promise((resolve) => (release = resolve)),
    });
    const first = readResetStatus("codex", { atLimit: false });
    const second = readResetStatus("codex", { atLimit: true });
    release(TWO_KINDS);
    expect(await Promise.all([first, second])).toEqual(["read", "read"]);
    expect(statusReads).toHaveLength(1);
  });

  it("returns to unknown when the account changes, and not when its token is renewed", async () => {
    fixtureResets();
    await readResetStatus("codex", { atLimit: false });
    let changes = 0;
    const stop = subscribeUsageResets(() => {
      changes += 1;
    });

    await signIn("fixture-account", "renewed-fixture-access");
    expect(usageResetsSnapshot("codex")?.available).toBe(3);
    expect(changes).toBe(0);

    await signIn("another-fixture-account");
    expect(changes).toBe(1);
    expect(usageResetsSnapshot("codex")).toBeUndefined();
    stop();
  });
});

describe("the status read of an account usage refresh", () => {
  it("reads under the same floor as the usage read", async () => {
    let now = 1_000_000;
    setUsageResetsNowForTests(() => now);
    const { statusReads } = fixtureResets();
    expect(
      (await refreshAccountUsage()).providers.find(({ id }) => id === "codex")?.resets,
    ).toBeDefined();
    now += QUOTA_MANUAL_REFRESH_MIN_INTERVAL_MS - 1;
    await refreshAccountUsage();
    expect(statusReads).toEqual([{ atLimit: false }]);
    now += 1;
    await refreshAccountUsage();
    expect(statusReads).toHaveLength(2);
  });

  it("waits out the failure cooldown after a failed read", async () => {
    let now = 1_000_000;
    setUsageResetsNowForTests(() => now);
    const { statusReads } = fixtureResets({
      status: async () => {
        throw new Error("fixture status failure");
      },
    });
    await refreshAccountUsage();
    now += QUOTA_FAILURE_RETRY_COOLDOWN_MS - 1;
    await refreshAccountUsage();
    expect(statusReads).toHaveLength(1);
    now += 1;
    await refreshAccountUsage();
    expect(statusReads).toHaveLength(2);
  });
});

describe("the status read at a quota stop", () => {
  const RESET_AT = Date.parse("2099-01-01T05:00:00.000Z");

  it("reads once per stop, and the same stop again only after ten minutes", async () => {
    let now = 1_000_000;
    setUsageResetsNowForTests(() => now);
    const { statusReads } = fixtureResets();

    readResetStatusAtStop(stopAt("codex", RESET_AT));
    await settle();
    readResetStatusAtStop(stopAt("codex", RESET_AT));
    await settle();
    expect(statusReads).toEqual([{ atLimit: true }]);

    readResetStatusAtStop(stopAt("codex", RESET_AT + 1));
    await settle();
    expect(statusReads).toHaveLength(2);

    now += STOP_READ_INTERVAL_MS - 1;
    readResetStatusAtStop(stopAt("codex", RESET_AT));
    await settle();
    expect(statusReads).toHaveLength(2);

    now += 1;
    readResetStatusAtStop(stopAt("codex", RESET_AT));
    await settle();
    expect(statusReads).toHaveLength(3);
  });

  it("stops asking for a stop after three failed reads in a row", async () => {
    let now = 1_000_000;
    setUsageResetsNowForTests(() => now);
    const { statusReads } = fixtureResets({
      status: async () => {
        throw new Error("fixture status failure");
      },
    });
    for (let stop = 0; stop < 5; stop++) {
      readResetStatusAtStop(stopAt("codex", RESET_AT));
      await settle();
      now += STOP_READ_INTERVAL_MS;
    }
    expect(statusReads).toHaveLength(3);
  });

  it("asks nothing for a provider without resets", async () => {
    const { statusReads } = fixtureResets();
    readResetStatusAtStop(stopAt("xai", RESET_AT));
    readResetStatusAtStop(stopAt("not-a-provider", RESET_AT));
    await settle();
    expect(statusReads).toEqual([]);
  });

  it("neither asks for nor offers a reset when the stop was another account's", async () => {
    const { statusReads } = fixtureResets();
    const account = { provider: "codex", id: "codex\0sign-in\0x1", identity: "" } as const;
    const stop = { ...stopAt("codex", RESET_AT), account };
    readResetStatusAtStop(stop);
    await settle();
    expect(statusReads).toEqual([]);
    expect(resetProviderAtStop(stop)).toBeUndefined();
    expect(resetProviderAtStop(stopAt("codex", RESET_AT))).toBe("codex");
  });

  it("asks nothing for a rate limit or a depleted balance", async () => {
    const { statusReads } = fixtureResets();
    readResetStatusAtStop({ ...stopAt("codex", RESET_AT), reason: "rate_limited" });
    readResetStatusAtStop({
      ...stopAt("codex", RESET_AT + 1),
      meta: {
        source: "stream-retry",
        errorClass: "quota-rate-limit",
        modal: true,
        retryable: false,
        title: "Credit balance too low",
        summary: "Credits ran out.",
        rawDetail: "",
        actions: [],
        providerContext: { provider: "codex", failure: "billing" },
      },
    });
    await settle();
    expect(statusReads).toEqual([]);
  });

  it("announces the status it learned", async () => {
    fixtureResets();
    let changes = 0;
    const stop = subscribeUsageResets(() => {
      changes += 1;
    });
    readResetStatusAtStop(stopAt("codex", null));
    await settle();
    expect(changes).toBe(1);
    expect(usageResetsSnapshot("codex")?.available).toBe(3);
    stop();
  });
});

describe("performReset", () => {
  it("reads the status first and refuses an offer the provider no longer lists", async () => {
    const { statusReads, performs } = fixtureResets();
    expect(await performReset("codex", "fixture-gone")).toEqual({
      outcome: "unavailable",
      message: "That reset is no longer available. Nothing was spent.",
    });
    expect(statusReads).toEqual([{ atLimit: true }]);
    expect(performs).toEqual([]);
  });

  it("refuses an offer that cannot be used now", async () => {
    const { performs } = fixtureResets();
    expect((await performReset("codex", "fixture-weekly")).outcome).toBe("unavailable");
    expect(performs).toEqual([]);
  });

  it("refuses when the status cannot be read", async () => {
    const { performs } = fixtureResets({
      status: async () => {
        throw new Error("fixture status failure");
      },
    });
    expect((await performReset("codex", "fixture-five-hour")).outcome).toBe("unavailable");
    expect(performs).toEqual([]);
  });

  it("answers unavailable for a provider without resets", async () => {
    expect(await performReset("xai", "fixture-five-hour")).toEqual({
      outcome: "unavailable",
      message: "That reset is no longer available. Nothing was spent.",
    });
  });

  it("refuses a second call while one is in flight", async () => {
    let release!: (result: UsageResetResult) => void;
    const { performs } = fixtureResets({
      perform: () => new Promise((resolve) => (release = resolve)),
    });
    const first = performReset("codex", "fixture-five-hour");
    while (performs.length === 0) await settle();
    expect(await performReset("codex", "fixture-five-hour")).toEqual({
      outcome: "unavailable",
      message: "A reset is already in progress.",
    });
    release({ outcome: "already_used", message: "" });
    expect((await first).outcome).toBe("already_used");
    expect(performs).toHaveLength(1);
  });

  it("repeats the same attempt after an unconfirmed one, and a new one after ten minutes", async () => {
    let now = 1_000_000;
    setUsageResetsNowForTests(() => now);
    const { performs } = fixtureResets({
      perform: async () => ({ outcome: "unconfirmed", message: "" }),
    });
    expect(await performReset("codex", "fixture-five-hour")).toEqual({
      outcome: "unconfirmed",
      message:
        "The reset could not be confirmed. Check your usage in a moment before trying again.",
    });
    await performReset("codex", "fixture-five-hour");
    now += UNCONFIRMED_ATTEMPT_KEPT_MS;
    await performReset("codex", "fixture-five-hour");
    expect(performs).toHaveLength(3);
    expect(performs[1]?.attempt).toBe(performs[0]?.attempt ?? "");
    expect(performs[2]?.attempt).not.toBe(performs[0]?.attempt ?? "");
  });

  it("starts a new attempt after an answered one", async () => {
    const { performs } = fixtureResets({
      perform: async () => ({ outcome: "not_needed", message: "" }),
    });
    await performReset("codex", "fixture-five-hour");
    await performReset("codex", "fixture-five-hour");
    expect(performs[1]?.attempt).not.toBe(performs[0]?.attempt ?? "");
  });

  it("asks the provider once when its request throws, and calls the attempt unconfirmed", async () => {
    const { performs } = fixtureResets({
      perform: async () => {
        throw new Error("fixture connection lost");
      },
    });
    expect((await performReset("codex", "fixture-five-hour")).outcome).toBe("unconfirmed");
    expect(performs).toHaveLength(1);
  });

  it("keeps the provider's own sentence and falls back to the shared wording", async () => {
    fixtureResets({ perform: async () => ({ outcome: "sign_in", message: "" }) });
    expect((await performReset("codex", "fixture-five-hour")).message).toBe(
      "Sign in again to use a reset.",
    );
    fixtureResets({
      perform: async () => ({ outcome: "not_needed", message: "Your limit lifted on its own." }),
    });
    expect((await performReset("codex", "fixture-five-hour")).message).toBe(
      "Your limit lifted on its own.",
    );
  });

  it("drops the exhausted observation and reads usage once after a reset", async () => {
    setProviderQuotaObservation("codex", {
      warning: null,
      routing: { trackingStatus: "tracked", balanceStatus: "exhausted" },
    });
    fixtureResets();
    let changes = 0;
    const stop = subscribeUsageResets(() => {
      changes += 1;
    });
    expect(await performReset("codex", "fixture-five-hour")).toEqual({
      outcome: "reset",
      message: "Limits refilled. Send your message to continue.",
    });
    expect(getProviderScopeEntries("codex")).toEqual([]);
    expect(usageReads).toBe(1);
    expect(changes).toBeGreaterThan(0);
    stop();
  });

  it("leaves the exhausted observation and usage alone when nothing was spent", async () => {
    setProviderQuotaObservation("codex", {
      warning: null,
      routing: { trackingStatus: "tracked", balanceStatus: "exhausted" },
    });
    fixtureResets({ perform: async () => ({ outcome: "already_used", message: "" }) });
    await performReset("codex", "fixture-five-hour");
    expect(getProviderScopeEntries("codex")).toHaveLength(1);
    expect(usageReads).toBe(0);
  });
});
