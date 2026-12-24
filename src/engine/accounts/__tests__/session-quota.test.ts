import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { sessionQuotaAccount, standardQuotaAccount } from "@/engine/accounts/quota-account.ts";
import {
  closeSessionSignIns,
  openSessionSignIns,
  rebindSessionSignIns,
  subscribeSessionSignIns,
} from "@/engine/accounts/session-sign-in.ts";
import { inheritedRouteRefusal } from "@/engine/background/subagents/fork/routing.ts";
import { resolveWorkflowAgentModelContextDetailed } from "@/engine/background/workflows/runtime/subagent/agent-routing.ts";
import { availableModelListing } from "@/engine/model/facts/available-models.ts";
import { exhaustedProviderLaunchError } from "@/engine/model/facts/model-pin.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { resolveJob } from "@/engine/model/jobs/resolve.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { translateResponseCodex } from "@/engine/providers/codex/stream.ts";
import { type CodexUsage, codexUsageToSseFrame } from "@/engine/providers/codex/usage.ts";
import { resetQuotaRefreshMetaForTests } from "@/engine/providers/quota-refresh.ts";
import * as providers from "@/engine/providers/registry.ts";
import { accountUsage } from "@/engine/session/usage/account.ts";
import {
  clearProviderQuotaObservations,
  getProviderScopeEntries,
  getRoutingUsage,
  getRoutingUsageSnapshot,
  setRoutingUsage,
  warningForProvider,
  worstProviderWarning,
} from "@/engine/session/usage/limits.ts";
import {
  clearProviderCooldowns,
  getProviderCooldown,
  listProviderCooldowns,
  markProviderCooldown,
} from "@/engine/session/usage/provider-health.ts";
import {
  providerRouteability,
  providerRoutingUsage,
  registerProviderQuotaReads,
} from "@/engine/session/usage/provider-routeability.ts";
import { applyScopedQuotaWarnings } from "@/engine/session/usage/quota-warning.ts";
import { assembleProviderTurn } from "@/engine/translator/assemble.ts";
import { type StreamRunner, streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

let root: string;
let previousConfig: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-quota-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  setCredentialsLoaderForTests(() => ({
    anthropic: { apiKey: "fixture-standard-key" },
    codex: {
      accessToken: "fixture-codex-token",
      refreshToken: "fixture-codex-refresh",
      accountId: "acct-codex-fixture",
      expiresAt: Date.now() + 3_600_000,
    },
  }));
  resetQuotaRefreshMetaForTests();
  setRoutingUsage("anthropic", { trackingStatus: "tracked", balanceStatus: "exhausted" });
  openSessionSignIns("quota-extra", { anthropic: "x1" });
});

afterEach(() => {
  closeSessionSignIns("quota-extra");
  closeSessionSignIns("quota-standard");
  setRoutingUsage("anthropic", null);
  clearProviderQuotaObservations("anthropic");
  clearProviderQuotaObservations("codex");
  clearProviderCooldowns();
  resetQuotaRefreshMetaForTests();
  setCredentialsLoaderForTests(null);
  restoreEnvVar("OTHERSIDE_CONFIG_DIR", previousConfig);
  removeScratch(root);
});

function context(sessionId: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-fable-5-2",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: root,
    multiProvider: true,
    ...overrides,
  };
}

function exhaustStandardFableWeekly(): void {
  clearProviderQuotaObservations("anthropic");
  applyScopedQuotaWarnings("anthropic", [
    {
      scopeKey: "seven_day_fable",
      displayLabel: "Anthropic Fable weekly",
      applicability: { type: "family", id: "fable" },
      label: "Fable weekly",
      utilization: 100,
      resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
      trackingStatus: "tracked",
    },
  ]);
}

describe("quota questions asked for a session", () => {
  test("a session on an extra sign-in launches an agent while the standard sign-in is exhausted", () => {
    expect(inheritedRouteRefusal(context("quota-standard"))).toContain("QuotaExhaustedError");
    expect(inheritedRouteRefusal(context("quota-extra"))).toBeNull();
    expect(
      exhaustedProviderLaunchError("anthropic", "anthropic", "claude-fable-5-2", {
        multiProvider: true,
      }),
    ).toContain("QuotaExhaustedError");
  });

  test("limits getters, cooldowns, and routeability answer for the account of the session's sign-in", () => {
    exhaustStandardFableWeekly();
    markProviderCooldown("anthropic", Date.now() + 60_000, "rate_limited", "claude-fable-5-2");

    const extra = { sessionId: "quota-extra" };
    const standard = { sessionId: "quota-standard" };

    expect(warningForProvider("anthropic", extra)).toBeNull();
    expect(warningForProvider("anthropic", standard)).not.toBeNull();
    expect(worstProviderWarning(extra)).toBeNull();
    expect(worstProviderWarning(standard)).not.toBeNull();
    expect(getRoutingUsage("anthropic", extra)).toBeNull();
    expect(getRoutingUsage("anthropic", standard)).not.toBeNull();
    expect(getProviderScopeEntries("anthropic", extra)).toEqual([]);
    expect(getProviderScopeEntries("anthropic", standard).length).toBeGreaterThan(0);
    expect(getRoutingUsageSnapshot(extra).byProvider.anthropic).toBeUndefined();
    expect(getRoutingUsageSnapshot(standard).byProvider.anthropic).toBeDefined();
    expect(getProviderCooldown("anthropic", "claude-fable-5-2", extra)).toBeNull();
    expect(getProviderCooldown("anthropic", "claude-fable-5-2", standard)).not.toBeNull();
    expect(listProviderCooldowns(extra)).toEqual([]);
    expect(listProviderCooldowns(standard).length).toBe(1);

    const synced: string[] = [];
    registerProviderQuotaReads({
      sync: ({ id }) => {
        synced.push(id);
      },
      lastFailedReadAtEpochMs: () => null,
      confirm: async () => {},
    });
    try {
      const extraRouteability = providerRouteability(
        "anthropic",
        "anthropic",
        "claude-fable-5-2",
        extra,
      );
      expect(synced).toEqual([sessionQuotaAccount(extra, "anthropic").id]);
      expect(extraRouteability.usable).toBe(true);
      expect(extraRouteability.quotaBlocked).toBe(false);
      expect(extraRouteability.cooldown).toBeNull();
      expect(extraRouteability.routing.source).toBe("unobserved");

      const extraRouting = providerRoutingUsage("anthropic", extra);
      expect(extraRouting.source).toBe("unobserved");

      const stdRouteability = providerRouteability(
        "anthropic",
        "anthropic",
        "claude-fable-5-2",
        standard,
      );
      expect(synced.at(-1)).toBe(standardQuotaAccount("anthropic").id);
      expect(stdRouteability.usable).toBe(false);
      expect(stdRouteability.quotaBlocked).toBe(true);
    } finally {
      registerProviderQuotaReads(undefined);
    }
  });

  test("available models and system prompt list Fable for the second sign-in and hide it for standard", () => {
    exhaustStandardFableWeekly();

    const extraModels = availableModelListing("anthropic", { sessionId: "quota-extra" }).flatMap(
      (group) => group.models.map((m) => m.id),
    );
    const stdModels = availableModelListing("anthropic", { sessionId: "quota-standard" }).flatMap(
      (group) => group.models.map((m) => m.id),
    );
    expect(extraModels).toContain("claude-fable-5-2");
    expect(stdModels).not.toContain("claude-fable-5-2");

    const provider = providers.get("anthropic");
    const extraTurn = assembleProviderTurn({
      ctx: context("quota-extra", { multiProvider: false }),
      provider,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      injections: makeQueue(),
      config: { ...DEFAULT_CONFIG, multiProvider: false },
    });
    const stdTurn = assembleProviderTurn({
      ctx: context("quota-standard", { multiProvider: false }),
      provider,
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      injections: makeQueue(),
      config: { ...DEFAULT_CONFIG, multiProvider: false },
    });
    const extraPrompt = extraTurn.harness.combined;
    const stdPrompt = stdTurn.harness.combined;
    expect(extraPrompt).toContain("- claude-fable-5-2");
    expect(stdPrompt).not.toContain("- claude-fable-5-2");
  });

  test("subagent and workflow launches keep the extra sign-in instead of refusing on the standard limit", () => {
    setRoutingUsage("anthropic", { trackingStatus: "tracked", balanceStatus: "exhausted" });

    const extraCtx = context("quota-extra", { model: "claude-opus-5-5" });
    const stdCtx = context("quota-standard", { model: "claude-opus-5-5" });

    expect(inheritedRouteRefusal(extraCtx)).toBeNull();
    expect(inheritedRouteRefusal(stdCtx)).toContain("QuotaExhaustedError");
    expect(resolveWorkflowAgentModelContextDetailed(extraCtx)).toMatchObject({
      ok: true,
      ctx: { provider: "anthropic", model: "claude-opus-5-5" },
    });
    expect(resolveWorkflowAgentModelContextDetailed(stdCtx).ok).toBe(false);
  });

  test("job resolution and accountUsage respect the session sign-in", async () => {
    await saveFor("anthropic", { apiKey: "fixture-standard-key" });
    exhaustStandardFableWeekly();
    const jobConfig = {
      ...DEFAULT_CONFIG,
      jobs: { imageParsing: ["anthropic/claude-fable-5-2"] },
    };
    const jobExtra = resolveJob("imageParsing", {
      session: null,
      sessionId: "quota-extra",
      config: jobConfig,
    });
    const jobStd = resolveJob("imageParsing", {
      session: null,
      sessionId: "quota-standard",
      config: jobConfig,
    });
    // A plain entry names the standard sign-in, whichever one the session is on.
    expect(jobExtra.lines[0]?.status).toBe("quotaBlocked");
    expect(jobStd.lines[0]?.status).toBe("quotaBlocked");

    const usageExtra = await accountUsage({ sessionId: "quota-extra" });
    const usageStd = await accountUsage({ sessionId: "quota-standard" });
    const anthropicExtra = usageExtra.providers.find((p) => p.id === "anthropic");
    const anthropicStd = usageStd.providers.find((p) => p.id === "anthropic");
    expect(anthropicExtra).toBeDefined();
    expect(anthropicStd).toBeDefined();
    expect(anthropicExtra?.scopes).toEqual([]);
    expect(anthropicExtra?.routing).toBeNull();
    expect(anthropicExtra?.warning).toBeNull();
    expect((anthropicStd?.scopes ?? []).length).toBeGreaterThan(0);
    expect(anthropicStd?.warning).not.toBeNull();
  });

  test("subscribeSessionSignIns notifies on open, rebind, and close", () => {
    let calls = 0;
    const stop = subscribeSessionSignIns(() => {
      calls += 1;
    });
    try {
      openSessionSignIns("sub-session-a", { anthropic: "x1" });
      expect(calls).toBe(1);
      rebindSessionSignIns("sub-session-a", { id: "sub-session-b", signIns: { anthropic: "x1" } });
      expect(calls).toBe(2);
      closeSessionSignIns("sub-session-b");
      expect(calls).toBe(3);
    } finally {
      stop();
      closeSessionSignIns("sub-session-a");
      closeSessionSignIns("sub-session-b");
    }
  });

  test("a quota refusal on an extra sign-in never marks the standard state even if the session switches mid-attempt", async () => {
    clearProviderQuotaObservations("anthropic");
    clearProviderCooldowns();

    const resetEpochMs = Date.now() + 3_600_000;
    const extraCtx = context("quota-extra");
    const runner: StreamRunner = {
      startStreamAttempt: () => ({
        events: {
          [Symbol.asyncIterator]: () => ({
            next: async () => {
              // Simulate switching back to standard while the extra-signed request is in flight.
              openSessionSignIns("quota-extra", {});
              throw new ProviderHttpError({
                provider: "anthropic",
                status: 429,
                body: "rate limit reached",
                quotaExhausted: true,
                quotaResetEpochMs: resetEpochMs,
              });
            },
          }),
        },
        abort: () => {},
      }),
      recoverableError: () => ({
        kind: "fail",
        reason: "quota_exhausted",
        quotaExhausted: true,
        quotaResetEpochMs: resetEpochMs,
      }),
    };

    const events = [];
    for await (const ev of streamWithRetry(extraCtx, runner, {})) events.push(ev);
    expect(events.some((ev) => ev.kind === "quota_exhausted")).toBe(true);
    expect(getProviderScopeEntries("anthropic")).toEqual([]);
    expect(getProviderCooldown("anthropic", "claude-fable-5-2")).toBeNull();

    // Now the same refusal on a standard-signed attempt DOES mark standard state.
    const stdCtx = context("quota-standard");
    const stdEvents = [];
    for await (const ev of streamWithRetry(stdCtx, runner, {})) stdEvents.push(ev);
    expect(stdEvents.some((ev) => ev.kind === "quota_exhausted")).toBe(true);
    expect(getProviderScopeEntries("anthropic").length).toBeGreaterThan(0);
  });

  test("codex rate_limits stream events name the account that signed the request", async () => {
    openSessionSignIns("quota-extra", { codex: "x2" });
    const usage: CodexUsage = {
      planType: "plus",
      primary: { utilization: 95, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
      secondary: null,
      credits: null,
    };
    const frame = codexUsageToSseFrame(usage);
    const completed = new TextEncoder().encode(
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{}}}\n\n',
    );
    const makeStream = () =>
      (async function* () {
        yield frame;
        yield completed;
      })();

    const extraEvents = [];
    for await (const ev of translateResponseCodex(makeStream(), {
      ctx: context("quota-extra", { provider: "codex", model: "gpt-6.1-terra" }),
      body: {},
    })) {
      extraEvents.push(ev);
    }
    expect(extraEvents.find((ev) => ev.kind === "usage_limits")).toMatchObject({
      account: sessionQuotaAccount({ sessionId: "quota-extra" }, "codex"),
    });

    const stdEvents = [];
    for await (const ev of translateResponseCodex(makeStream(), {
      ctx: context("quota-standard", { provider: "codex", model: "gpt-6.1-terra" }),
      body: {},
    })) {
      stdEvents.push(ev);
    }
    expect(stdEvents.find((ev) => ev.kind === "usage_limits")).toMatchObject({
      account: standardQuotaAccount("codex"),
    });
  });
});
