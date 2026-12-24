import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  clearUsageLimits,
  defaultLimits,
  getCurrentLimits,
  getProviderScopeEntries,
  getRawUtilization,
  hasObservedUsageLimits,
  recordServerQuotaRefusal,
  setUsageLimits,
  sweepExpiredRoutingUsage,
} from "@/engine/session/usage/limits.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import { ingestAnthropicHeaders } from "../rate-limits.ts";
import { applyAnthropicUsageLimits } from "../usage.ts";

const reset = Math.floor(Date.now() / 1000) + 3600;

function reading(window: "5h" | "7d", ratio: number, resetsAt = reset) {
  return {
    [`anthropic-ratelimit-unified-${window}-utilization`]: String(ratio),
    [`anthropic-ratelimit-unified-${window}-reset`]: String(resetsAt),
  };
}

function route(model = "claude-haiku-5-5") {
  return providerRouteability("anthropic", "anthropic", model);
}

function scope(key: string) {
  return getProviderScopeEntries("anthropic").find((entry) => entry.scopeKey === key);
}

beforeEach(() => {
  clearUsageLimits();
});

afterEach(() => {
  clearUsageLimits();
});

describe("ingestAnthropicHeaders", () => {
  it("tracks the ratios and independent reset times of both account windows", () => {
    ingestAnthropicHeaders(
      new Headers({ ...reading("5h", 0.05), ...reading("7d", 0.01, reset + 3600) }),
    );
    expect(route().routing.state).toMatchObject({ trackingStatus: "tracked", utilizationPct: 5 });
    expect(scope("five_hour")?.routing?.resetsAtEpochMs).toBe(reset * 1000);
    expect(scope("seven_day")?.routing).toMatchObject({
      utilizationPct: 1,
      resetsAtEpochMs: (reset + 3600) * 1000,
    });
    sweepExpiredRoutingUsage(reset * 1000);
    expect(scope("five_hour")).toBeUndefined();
    expect(route().routing.state.utilizationPct).toBe(1);
  });

  it("updates only the reported window without refreshing the other window's age", () => {
    const usage = { utilization: 5, resetsAt: new Date(reset * 1000).toISOString() };
    applyAnthropicUsageLimits({ fiveHour: usage, sevenDay: usage });
    const weekly = scope("seven_day");
    ingestAnthropicHeaders(new Headers(reading("5h", 0.06)));
    expect(scope("seven_day")).toEqual(weekly);
    expect(getRawUtilization().seven_day?.utilization).toBe(0.05);
    expect(route().routing.state).toMatchObject({ trackingStatus: "tracked", utilizationPct: 6 });
  });

  it("keeps a fully used window blocked despite allowed status and later partial headers", () => {
    ingestAnthropicHeaders(
      new Headers({ "anthropic-ratelimit-unified-status": "allowed", ...reading("7d", 1) }),
    );
    expect(route().quotaBlocked).toBe(true);
    ingestAnthropicHeaders(new Headers(reading("5h", 0.05)));
    expect(route().routing.state.utilizationPct).toBe(100);
    expect(route().quotaBlocked).toBe(true);
  });

  it("keeps an active rejection despite an incomplete subsequent response", () => {
    ingestAnthropicHeaders(
      new Headers({
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": String(reset),
        ...reading("7d", 0.05),
      }),
    );
    ingestAnthropicHeaders(new Headers(reading("5h", 0.05)));
    expect(route().quotaBlocked).toBe(true);
    expect(getCurrentLimits().status).toBe("rejected");
  });

  it("does not shorten a refusal when a delayed response reports an expired reset", () => {
    for (const resetsAt of [reset, reset - 7200]) {
      ingestAnthropicHeaders(
        new Headers({
          "anthropic-ratelimit-unified-status": "rejected",
          "anthropic-ratelimit-unified-reset": String(resetsAt),
        }),
      );
    }
    expect(route().quotaBlocked).toBe(true);
    expect(getCurrentLimits().resetsAt).toBe(reset);
  });

  it("does not treat overage as included usage or clear it on a partial response", () => {
    ingestAnthropicHeaders(
      new Headers({
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-overage-status": "allowed",
        "anthropic-ratelimit-unified-reset": String(reset),
      }),
    );
    ingestAnthropicHeaders(new Headers(reading("5h", 0.05)));
    expect(getCurrentLimits().isOverageActive).toBe(true);
  });

  it("does not establish tracking from expired, malformed or incomplete readings", () => {
    ingestAnthropicHeaders(
      new Headers({
        ...reading("5h", 0.05, reset - 7200),
        "anthropic-ratelimit-unified-7d-utilization": "0.05",
        "anthropic-ratelimit-unified-7d-surpassed-threshold": "0.05",
      }),
    );
    ingestAnthropicHeaders(
      new Headers({
        ...reading("5h", -1),
        "anthropic-ratelimit-unified-7d-reset": String(reset),
        "anthropic-ratelimit-unified-7d-utilization": " ",
      }),
    );
    expect(getRawUtilization()).toEqual({});
    expect(route().routing.state.trackingStatus).not.toBe("tracked");
  });

  it("preserves family and model refusals without blocking unrelated models", () => {
    applyAnthropicUsageLimits({
      sevenDayFable: { utilization: 100, resetsAt: new Date(reset * 1000).toISOString() },
    });
    recordServerQuotaRefusal({ provider: "anthropic", model: "claude-opus-5-5" }, reset * 1000);
    ingestAnthropicHeaders(new Headers(reading("5h", 0.05)));
    expect(route("claude-fable-5-2").quotaBlocked).toBe(true);
    expect(route("claude-opus-5-5").quotaBlocked).toBe(true);
    expect(route().usable).toBe(true);
  });

  it("never merges a previous account's windows into new headers", () => {
    const previous = process.env.OTHERSIDE_ANTHROPIC_API_KEY;
    try {
      process.env.OTHERSIDE_ANTHROPIC_API_KEY = "fixture-first";
      ingestAnthropicHeaders(new Headers(reading("7d", 1)));
      process.env.OTHERSIDE_ANTHROPIC_API_KEY = "fixture-next";
      ingestAnthropicHeaders(new Headers(reading("5h", 0.05)));
      expect(scope("seven_day")).toBeUndefined();
      expect(getRawUtilization().seven_day).toBeUndefined();
      expect(scope("five_hour")?.routing?.utilizationPct).toBe(5);
    } finally {
      if (previous === undefined) delete process.env.OTHERSIDE_ANTHROPIC_API_KEY;
      else process.env.OTHERSIDE_ANTHROPIC_API_KEY = previous;
    }
  });

  it("still replaces all scopes on a complete usage write", () => {
    ingestAnthropicHeaders(new Headers(reading("7d", 1)));
    setUsageLimits({}, defaultLimits());
    expect(scope("seven_day")).toBeUndefined();
    expect(getRawUtilization()).toEqual({});
    expect(route().quotaBlocked).toBe(false);
  });

  it("ignores responses without Anthropic rate-limit headers", () => {
    ingestAnthropicHeaders(new Headers({ "content-type": "application/json" }));

    expect(hasObservedUsageLimits()).toBe(false);
  });

  it("does not replace a prior limit snapshot with an empty response", () => {
    ingestAnthropicHeaders(
      new Headers({
        "anthropic-ratelimit-unified-status": "rejected",
        "anthropic-ratelimit-unified-reset": "123",
      }),
    );
    expect(hasObservedUsageLimits()).toBe(true);
    expect(getCurrentLimits().status).toBe("rejected");

    ingestAnthropicHeaders(new Headers({ "content-type": "application/json" }));

    expect(hasObservedUsageLimits()).toBe(true);
    expect(getCurrentLimits().status).toBe("rejected");
  });
});
