import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { closeSessionSignIns, openSessionSignIns } from "@/engine/accounts/session-sign-in.ts";
import type {
  RoutingUsageSnapshot,
  RoutingUsageState,
  ScopeApplicability,
  ScopedQuotaEntry,
} from "@/engine/session/usage/limits.ts";
import { getRoutingUsageSnapshot, setRoutingUsage } from "@/engine/session/usage/limits.ts";
import {
  beginUsageLoad,
  blockedRoutingRows,
  formatUsageResetText,
  initialUsageTab,
  restartUsageLoad,
  usageTabIndex,
} from "../data";

function snapshot(
  byProvider: RoutingUsageSnapshot["byProvider"],
  byProviderScope: RoutingUsageSnapshot["byProviderScope"] = {},
): RoutingUsageSnapshot {
  return { byProvider, byProviderScope };
}

describe("usage tab identity", () => {
  it("opens /usage on the current provider", () => {
    expect(initialUsageTab("current", "kimi")).toBe("kimi");
    expect(initialUsageTab("current", "codex")).toBe("codex");
  });

  it("keeps the selected provider when credential tabs expand or reorder", () => {
    const selected = initialUsageTab("current", "kimi");
    expect(usageTabIndex([{ id: "general" }, { id: "kimi" }], selected)).toBe(1);
    expect(
      usageTabIndex(
        [
          { id: "general" },
          { id: "anthropic" },
          { id: "antigravity" },
          { id: "codex" },
          { id: "kimi" },
        ],
        selected,
      ),
    ).toBe(4);
  });
});

describe("usage refresh state", () => {
  const loaded = { status: "loaded" as const, data: { windows: ["weekly"] } };

  it("preserves the last payload while restarting and loading", () => {
    const idle = restartUsageLoad(loaded);
    expect(idle).toEqual({ status: "idle", data: loaded.data });
    expect(beginUsageLoad(idle)).toEqual({ status: "loading", data: loaded.data });
  });

  it("keeps when the retained payload was fetched through restart and load", () => {
    const fetched = { ...loaded, fetchedAtEpochMs: 1_000 };
    expect(beginUsageLoad(restartUsageLoad(fetched))).toEqual({
      status: "loading",
      data: loaded.data,
      fetchedAtEpochMs: 1_000,
    });
  });
});

describe("blockedRoutingRows", () => {
  const spent: RoutingUsageState = {
    trackingStatus: "tracked",
    balanceStatus: "exhausted",
    observedAtEpochMs: Date.now(),
    utilizationPct: 100,
  };
  function scope(
    applicability: ScopeApplicability,
    routing: RoutingUsageState = spent,
  ): ScopedQuotaEntry {
    return {
      applicability,
      routing,
      scopeKey: "fixture",
      displayLabel: "Fixture limit",
      warning: null,
    };
  }

  it("names blocked models and families without claiming the whole account is out of funds", () => {
    const rows = blockedRoutingRows(
      snapshot(
        { antigravity: spent, xai: spent, anthropic: spent },
        {
          antigravity: {
            claude: scope({ type: "family", id: "claude-gpt" }),
            gemini: scope(
              { type: "family", id: "gemini" },
              { ...spent, balanceStatus: "available" },
            ),
          },
          xai: {
            specific: scope(
              { type: "model", id: "grok-4.6" },
              {
                trackingStatus: "tracked",
                balanceStatus: "exhausted",
                observedAtEpochMs: Date.now(),
              },
            ),
          },
          anthropic: { weekly: scope({ type: "family", id: "fable" }) },
        },
      ),
    );
    expect(rows.map((r) => r.value)).toEqual([
      "Antigravity · Claude/GPT 100%",
      "xAI · grok-4.6 limit reached",
      "Anthropic · Fable weekly 100%",
    ]);
  });

  it("ignores informational and expired scopes even when the aggregate says exhausted", () => {
    expect(
      blockedRoutingRows(
        snapshot(
          { codex: spent },
          {
            codex: {
              other: scope({ type: "informational" }),
              expired: scope({ type: "global" }, { ...spent, resetsAtEpochMs: Date.now() - 1 }),
            },
          },
        ),
      ),
    ).toEqual([]);
  });

  it("returns no rows when nothing is over threshold", () => {
    expect(blockedRoutingRows(snapshot({}))).toEqual([]);
    expect(
      blockedRoutingRows(
        snapshot({
          xai: {
            trackingStatus: "tracked",
            utilizationPct: 80,
            observedAtEpochMs: 0,
            balanceStatus: "available",
          },
        }),
      ),
    ).toEqual([]);
  });

  it("flags a tracked provider at the block threshold (fully spent)", () => {
    const rows = blockedRoutingRows(
      snapshot({
        xai: {
          trackingStatus: "tracked",
          utilizationPct: 100,
          observedAtEpochMs: 0,
          balanceStatus: "unknown",
        },
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toBe("Quota blocks");
    expect(rows[0]?.value).toContain("100%");
  });

  it("explicit available signal keeps a 100% provider unblocked", () => {
    const rows = blockedRoutingRows(
      snapshot({
        xai: {
          trackingStatus: "tracked",
          utilizationPct: 100,
          observedAtEpochMs: 0,
          balanceStatus: "available",
        },
      }),
    );
    expect(rows).toEqual([]);
  });

  it("keeps a near-limit xAI quota visible when balance is still available", () => {
    const rows = blockedRoutingRows(
      snapshot({
        xai: {
          trackingStatus: "tracked",
          utilizationPct: 96,
          observedAtEpochMs: 0,
          balanceStatus: "available",
        },
      }),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.label).toBe("Quota warnings");
    expect(rows[0]?.value).toContain("96%");
  });

  it("does not flag a tracked non-xAI provider below 100%", () => {
    const rows = blockedRoutingRows(
      snapshot({
        codex: {
          trackingStatus: "tracked",
          utilizationPct: 99.5,
          observedAtEpochMs: 0,
          balanceStatus: "available",
        },
      }),
    );
    expect(rows).toEqual([]);
  });

  it("flags an exhausted balance regardless of utilization", () => {
    const rows = blockedRoutingRows(
      snapshot({
        minimax: {
          trackingStatus: "unknown",
          observedAtEpochMs: 0,
          balanceStatus: "exhausted",
        },
      }),
    );
    expect(rows[0]?.value).toContain("limit reached");
  });

  it("does not block an untracked provider even above the threshold", () => {
    const rows = blockedRoutingRows(
      snapshot({
        deepseek: {
          trackingStatus: "untracked",
          utilizationPct: 99,
          observedAtEpochMs: 0,
          balanceStatus: "available",
        },
      }),
    );
    expect(rows).toEqual([]);
  });

  it("omits standard-sign-in blocks for a session running on an extra sign-in", () => {
    const sessionId = "usage-data-extra-signin";
    openSessionSignIns(sessionId, { anthropic: "x2" });
    try {
      setRoutingUsage("anthropic", { trackingStatus: "tracked", utilizationPct: 100 });
      const rows = (session: { sessionId: string }) =>
        blockedRoutingRows(getRoutingUsageSnapshot(session), session);
      expect(rows({ sessionId })).toEqual([]);
      expect(rows({ sessionId: "usage-data-standard" })).toHaveLength(1);
    } finally {
      closeSessionSignIns(sessionId);
      setRoutingUsage("anthropic", null);
    }
  });
});

describe("usage reset text", () => {
  afterEach(() => setSystemTime());

  it("names the day when the reset falls on a later day within 24 hours", () => {
    setSystemTime(new Date(2026, 9, 30, 22, 0));
    const text = formatUsageResetText(new Date(2026, 9, 31, 4, 0).toISOString(), false, true);
    expect(text).toBe("Oct 31 at 4am");
  });

  it("keeps the bare time for a reset later the same day", () => {
    setSystemTime(new Date(2026, 9, 30, 9, 0));
    const text = formatUsageResetText(new Date(2026, 9, 30, 16, 30).toISOString(), false, true);
    expect(text).toBe("4:30pm");
  });
});
