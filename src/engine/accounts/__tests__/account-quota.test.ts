import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import {
  sessionQuotaAccount,
  signInQuotaAccount,
  standardQuotaAccount,
} from "@/engine/accounts/quota-account.ts";
import {
  closeSessionSignIns,
  openSessionSignIns,
  resolveSessionSignIn,
} from "@/engine/accounts/session-sign-in.ts";
import { confirmWindowQuota, resolveWindowEngine } from "@/engine/computer-use/routes.ts";
import { decideLaunchOnFreshQuota } from "@/engine/model/facts/launch-quota.ts";
import { exhaustedProviderLaunchError } from "@/engine/model/facts/model-pin.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { forceHttpFallback } from "@/engine/providers/codex/transport/state.ts";
import {
  cachedProviderUsage,
  confirmProviderQuota,
  quotaRefreshMeta,
  refreshProviderQuota,
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
  syncSharedProviderQuota,
} from "@/engine/providers/quota-refresh.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  accountUsage,
  refreshAccountUsage,
  subscribeAccountUsage,
} from "@/engine/session/usage/account.ts";
import {
  clearProviderQuotaObservations,
  getProviderScopeEntries,
  getRoutingUsage,
  setRoutingUsage,
  warningForProvider,
  worstProviderWarning,
} from "@/engine/session/usage/limits.ts";
import {
  clearProviderCooldown,
  clearProviderCooldowns,
  getProviderCooldown,
  markProviderCooldown,
} from "@/engine/session/usage/provider-health.ts";
import {
  providerRouteability,
  registerProviderQuotaReads,
} from "@/engine/session/usage/provider-routeability.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import {
  addExtraSignIn,
  removeExtraSignIn,
  replaceExtraSignInCredential,
} from "@/kernel/storage/extra-sign-ins.ts";

const OPUS = "claude-opus-5-5";
const EXTRA = { sessionId: "on-extra" };
const STANDARD = { sessionId: "on-standard" };
const HOUR_MS = 3_600_000;
const originalFetch = globalThis.fetch;
let root: string;
let previousConfig: string | undefined;
let sent: { url: string; authorization: string | null }[];
let reply: (authorization: string | null, url: string) => Response | Promise<Response>;

function forgetQuota(): void {
  resetQuotaRefreshMetaForTests();
  clearProviderCooldowns();
}

beforeEach(() => {
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  root = mkdtempSync(join(tmpdir(), "account-quota-"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  forgetQuota();
  registerAllProviders();
  sent = [];
  reply = () => {
    throw new Error("unexpected request");
  };
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    const key = headers.get("x-api-key");
    const authorization = headers.get("Authorization") ?? (key && `Bearer ${key}`);
    sent.push({ url: String(input), authorization });
    return reply(authorization, String(input));
  }) as typeof fetch;
});

afterEach(async () => {
  for (const { sessionId } of [EXTRA, STANDARD]) closeSessionSignIns(sessionId);
  for (const provider of ["anthropic", "codex", "kimi", "xai"] as const) {
    setQuotaRefresherForTests(provider, null);
    clearProviderQuotaObservations(provider);
  }
  forgetQuota();
  registerProviderQuotaReads(undefined);
  globalThis.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

function tokens(name: string, extra: Record<string, unknown> = {}) {
  return {
    accessToken: `${name}-access`,
    refreshToken: `${name}-refresh`,
    expiresAt: Date.now() + HOUR_MS,
    scopes: ["user:inference", "user:profile"],
    accountUuid: name,
    accountId: name,
    ...extra,
  };
}

async function addExtra(provider: ProviderId, kind: string, credential: unknown) {
  const id = await addExtraSignIn(provider, () => ({
    kind,
    credential,
    addedAt: "fixture",
    install: { installationId: "fixture-installation" },
  }));
  openSessionSignIns(EXTRA.sessionId, { [provider]: id });
  return id;
}

/** Two subscriptions of one provider in one process: a session on each. */
async function twoAnthropicAccounts(): Promise<string> {
  await saveFor("anthropic", tokens("standard"));
  return addExtra("anthropic", "oauth", tokens("extra"));
}

function context(sessionId: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: OPUS,
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: root,
    ...overrides,
  };
}

async function runRequest(ctx: RequestContext): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  const body = { model: ctx.model, messages: [] };
  const provider = providers.get(ctx.provider);
  for await (const event of streamWithRetry(ctx, provider, body, { maxAttempts: 1 }))
    events.push(event);
  return events;
}

function limitHeaders(utilization: number): Record<string, string> {
  return {
    "anthropic-ratelimit-unified-status": utilization >= 1 ? "rejected" : "allowed",
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
    "anthropic-ratelimit-unified-reset": String(Math.floor((Date.now() + HOUR_MS) / 1000)),
    "anthropic-ratelimit-unified-5h-utilization": String(utilization),
    "anthropic-ratelimit-unified-5h-reset": String(Math.floor((Date.now() + HOUR_MS) / 1000)),
  };
}

function refused(): Response {
  return new Response(
    JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "limit" } }),
    { status: 429, headers: limitHeaders(1) },
  );
}

function usable(session: { sessionId: string }, provider: ProviderId = "anthropic", model = OPUS) {
  return providerRouteability(provider, undefined, model, session).usable;
}

describe("two accounts of one provider in one process", () => {
  test("a refusal on the extra blocks its session and leaves the standard one", async () => {
    await twoAnthropicAccounts();
    reply = refused;
    const events = await runRequest(context(EXTRA.sessionId));

    expect(sent.map(({ authorization }) => authorization)).toEqual(["Bearer extra-access"]);
    expect(events.at(-1)).toMatchObject({
      kind: "quota_exhausted",
      account: sessionQuotaAccount(EXTRA, "anthropic"),
    });
    expect(usable(EXTRA)).toBe(false);
    expect(warningForProvider("anthropic", EXTRA)?.severity).toBe("error");
    expect(worstProviderWarning(EXTRA)).not.toBeNull();
    expect(exhaustedProviderLaunchError("anthropic", undefined, OPUS, EXTRA)).toContain(
      "QuotaExhaustedError",
    );
    expect(usable(STANDARD)).toBe(true);
    expect(getProviderScopeEntries("anthropic", STANDARD)).toEqual([]);
    expect(worstProviderWarning(STANDARD)).toBeNull();
  });

  test("a refusal on the standard one leaves the extra", async () => {
    await twoAnthropicAccounts();
    reply = refused;
    await runRequest(context(STANDARD.sessionId));
    expect(usable(STANDARD)).toBe(false);
    expect(usable(EXTRA)).toBe(true);
    expect(getProviderScopeEntries("anthropic", EXTRA)).toEqual([]);
  });

  test("clearing one account leaves the other exhausted and cooling down", async () => {
    await twoAnthropicAccounts();
    const extra = sessionQuotaAccount(EXTRA, "anthropic");
    for (const subject of ["anthropic", extra] as const) {
      setRoutingUsage(subject, { trackingStatus: "tracked", balanceStatus: "exhausted" });
      markProviderCooldown(subject, null, "rate_limited", OPUS);
    }
    clearProviderQuotaObservations(extra);
    clearProviderCooldown(extra);
    expect(usable(EXTRA)).toBe(true);
    expect(getRoutingUsage("anthropic", STANDARD)?.balanceStatus).toBe("exhausted");
    expect(getProviderCooldown("anthropic", OPUS, STANDARD)).not.toBeNull();
  });

  test("one user in two organizations has two quotas", async () => {
    await saveFor("anthropic", tokens("user", { organizationUuid: "org-one" }));
    await addExtra("anthropic", "oauth", tokens("user", { organizationUuid: "org-two" }));
    setRoutingUsage("anthropic", { trackingStatus: "tracked", balanceStatus: "exhausted" });
    expect(usable(STANDARD)).toBe(false);
    expect(usable(EXTRA)).toBe(true);
  });

  test("two sign-ins that name no account never share one", async () => {
    await saveFor("xai", tokens("standard", { accountId: undefined }));
    const ids = [];
    for (const name of ["one", "two"])
      ids.push(await addExtra("xai", "oauth", tokens(name, { accountId: undefined })));
    const keys = ids.map((id) => {
      openSessionSignIns(EXTRA.sessionId, { xai: id });
      return sessionQuotaAccount(EXTRA, "xai").id;
    });
    expect(new Set([...keys, standardQuotaAccount("xai").id]).size).toBe(3);
  });
});

describe("a session that switches account while a request is in flight", () => {
  test("headers and the refusal stay with the account that signed the request", async () => {
    await twoAnthropicAccounts();
    const extra = sessionQuotaAccount(EXTRA, "anthropic");
    reply = () => {
      openSessionSignIns(EXTRA.sessionId, {});
      return refused();
    };
    await runRequest(context(EXTRA.sessionId));
    // The session now answers on the standard sign-in, which nothing was seen on.
    expect(usable(EXTRA)).toBe(true);
    expect(getProviderScopeEntries("anthropic")).toEqual([]);
    openSessionSignIns(EXTRA.sessionId, { anthropic: "x1" });
    expect(sessionQuotaAccount(EXTRA, "anthropic")).toEqual(extra);
    expect(usable(EXTRA)).toBe(false);
  });

  test("a request retried after the standard sign-in was replaced is filed under the new one", async () => {
    await saveFor("anthropic", tokens("before"));
    const before = standardQuotaAccount("anthropic");
    reply = async (authorization) => {
      if (authorization !== "Bearer before-access") return refused();
      await saveFor("anthropic", tokens("after"));
      return new Response("expired", { status: 401 });
    };
    await runRequest(context(STANDARD.sessionId));
    expect(sent.at(-1)?.authorization).toBe("Bearer after-access");
    expect(standardQuotaAccount("anthropic").id).not.toBe(before.id);
    expect(usable(STANDARD)).toBe(false);
  });

  test("a Codex header arriving after the switch names the account that signed", async () => {
    await saveFor("codex", tokens("standard"));
    await addExtra("codex", "oauth", tokens("extra"));
    const extra = sessionQuotaAccount(EXTRA, "codex");
    forceHttpFallback(EXTRA.sessionId, "fixture");
    reply = () => {
      openSessionSignIns(EXTRA.sessionId, {});
      return new Response(
        'event: response.completed\ndata: {"type":"response.completed","response":{}}\n\n',
        { headers: { "x-codex-primary-used-percent": "100" } },
      );
    };
    const ctx = context(EXTRA.sessionId, { provider: "codex", model: "gpt-6.1-terra" });
    const events = await runRequest(ctx);
    expect(sent.map(({ authorization }) => authorization)).toEqual(["Bearer extra-access"]);
    expect(events.find(({ kind }) => kind === "usage_limits")).toMatchObject({ account: extra });
  });

  test("the usage read after a reply is made for the account that sent it", async () => {
    await saveFor("kimi", { apiKey: "standard" });
    const id = await addExtra("kimi", "api_key", { apiKey: "extra" });
    reply = (_authorization, url) => {
      if (!url.includes("usages")) {
        openSessionSignIns(EXTRA.sessionId, {});
        return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n');
      }
      return Response.json({ usage: { used: 100, limit: 100 } });
    };
    await runRequest(context(EXTRA.sessionId, { provider: "kimi", model: "k3" })).catch(() => {});
    openSessionSignIns(EXTRA.sessionId, { kimi: id });
    const extra = sessionQuotaAccount(EXTRA, "kimi");
    for (let i = 0; i < 50 && quotaRefreshMeta(extra).lastSuccessAtEpochMs === null; i++)
      await Bun.sleep(1);
    expect(sent.map(({ authorization }) => authorization)).toEqual([
      "Bearer extra",
      "Bearer extra",
    ]);
    expect(usable(EXTRA, "kimi", "k3")).toBe(false);
    expect(usable(STANDARD, "kimi", "k3")).toBe(true);
  });
});

describe("a removed or renewed extra", () => {
  test("removal forgets its quota and a late answer brings nothing back", async () => {
    const id = await twoAnthropicAccounts();
    const signIn = resolveSessionSignIn(EXTRA, "anthropic");
    const extra = signInQuotaAccount("anthropic", signIn);
    setRoutingUsage(extra, { trackingStatus: "tracked", balanceStatus: "exhausted" });
    const pending = Promise.withResolvers<unknown>();
    setQuotaRefresherForTests("anthropic", {
      fetch: () => pending.promise,
      apply: (_data, account) => {
        setRoutingUsage(account, { trackingStatus: "tracked", balanceStatus: "exhausted" });
      },
    });
    const read = refreshProviderQuota("anthropic", { signIn });
    await removeExtraSignIn("anthropic", id);
    pending.resolve({});
    expect(await read).toMatchObject({ ok: false });
    expect(cachedProviderUsage(extra)).toBeNull();
    expect(usable(EXTRA)).toBe(true);

    // A new sign-in takes a new id, and starts with nothing known.
    await addExtra("anthropic", "oauth", tokens("replacement"));
    expect(getProviderScopeEntries("anthropic", EXTRA)).toEqual([]);
  });

  test("a usage read asked for after removal is not sent", async () => {
    await saveFor("kimi", { apiKey: "standard" });
    const id = await addExtra("kimi", "api_key", { apiKey: "extra" });
    const signIn = resolveSessionSignIn(EXTRA, "kimi");
    await removeExtraSignIn("kimi", id);
    expect(await refreshProviderQuota("kimi", { signIn })).toMatchObject({ ok: false });
    expect(sent).toHaveLength(0);
  });

  test("a renewed token keeps the account's quota", async () => {
    const id = await twoAnthropicAccounts();
    const before = sessionQuotaAccount(EXTRA, "anthropic");
    setRoutingUsage(before, { trackingStatus: "tracked", balanceStatus: "exhausted" });
    await replaceExtraSignInCredential("anthropic", id, () =>
      tokens("extra", { accessToken: "renewed", refreshToken: "renewed" }),
    );
    expect(sessionQuotaAccount(EXTRA, "anthropic")).toEqual(before);
    expect(usable(EXTRA)).toBe(false);
  });
});

describe("usage reads", () => {
  test("an extra's read is applied, cooled down and shared like the standard one's", async () => {
    await saveFor("kimi", { apiKey: "standard" });
    await addExtra("kimi", "api_key", { apiKey: "extra" });
    reply = () => Response.json({ usage: { used: 100, limit: 100 } });
    const signIn = resolveSessionSignIn(EXTRA, "kimi");
    const extra = signInQuotaAccount("kimi", signIn);
    await Promise.all([
      refreshProviderQuota("kimi", { signIn }),
      refreshProviderQuota("kimi", { signIn }),
    ]);
    expect(await refreshProviderQuota("kimi", { signIn })).toMatchObject({ source: "cache" });
    expect(sent).toHaveLength(1);
    expect(usable(EXTRA, "kimi", "k3")).toBe(false);
    expect(quotaRefreshMeta("kimi").lastSuccessAtEpochMs).toBeNull();

    // Another process starts with nothing and adopts it without a request.
    forgetQuota();
    clearProviderQuotaObservations(extra);
    syncSharedProviderQuota("kimi");
    expect(getProviderScopeEntries("kimi", STANDARD)).toEqual([]);
    expect(usable(EXTRA, "kimi", "k3")).toBe(false);
    expect(sent).toHaveLength(1);
  });

  test("account usage reads the session's accounts and no idle one", async () => {
    await saveFor("kimi", { apiKey: "standard" });
    await addExtra("kimi", "api_key", { apiKey: "extra" });
    reply = () => Response.json({ usage: { used: 90, limit: 100 } });
    await accountUsage(EXTRA);
    expect(sent).toHaveLength(0);
    const { providers: read } = await refreshAccountUsage(EXTRA);
    expect(sent.map(({ authorization }) => authorization)).toEqual(["Bearer extra"]);
    expect(read.find(({ id }) => id === "kimi")?.warning).not.toBeNull();
    const standard = (await accountUsage(STANDARD)).providers.find(({ id }) => id === "kimi");
    expect(standard).toMatchObject({ scopes: [], warning: null, routing: null });
  });

  test("a balance or a failed read of any account is announced", async () => {
    await addExtra("deepseek", "api_key", { apiKey: "extra" });
    const signIn = resolveSessionSignIn(EXTRA, "deepseek");
    let announced = 0;
    const stop = subscribeAccountUsage(() => {
      announced += 1;
    });
    try {
      reply = () => Response.json({ is_available: true });
      await refreshProviderQuota("deepseek", { signIn });
      expect(announced).toBe(1);
      reply = () => new Response("down", { status: 503 });
      await refreshProviderQuota("deepseek", { signIn, force: true });
      expect(announced).toBe(2);
    } finally {
      stop();
    }
  });

  test("a launch refused on an extra confirms that extra, not the standard one", async () => {
    await saveFor("kimi", { apiKey: "standard" });
    await addExtra("kimi", "api_key", { apiKey: "extra" });
    setRoutingUsage(sessionQuotaAccount(EXTRA, "kimi"), {
      trackingStatus: "tracked",
      balanceStatus: "exhausted",
      observedAtEpochMs: Date.now() - 60_000,
    });
    reply = () => Response.json({ usage: { used: 1, limit: 100 } });
    const refusal = await decideLaunchOnFreshQuota(() =>
      exhaustedProviderLaunchError("kimi", undefined, "k3", EXTRA),
    );
    expect(sent.map(({ authorization }) => authorization)).toEqual(["Bearer extra"]);
    expect(refusal).toBeNull();
  });

  test("a sign-in with nothing to read is unsupported and never blocks", async () => {
    await saveFor("anthropic", tokens("standard"));
    await addExtra("anthropic", "api_key", { apiKey: "fixture" });
    const signIn = resolveSessionSignIn(EXTRA, "anthropic");
    const unsupported = { ok: true, source: "unsupported", data: null } as const;
    expect(await refreshProviderQuota("anthropic", { signIn })).toEqual(unsupported);
    expect(await confirmProviderQuota("anthropic", EXTRA)).toEqual(unsupported);
    expect(sent).toHaveLength(0);
    expect(usable(EXTRA)).toBe(true);
    expect(resolveWindowEngine(windowSession)).toMatchObject({ usable: true });
  });
});

const windowSession = {
  sessionId: EXTRA.sessionId,
  provider: "anthropic",
  multiProvider: false,
} as const;

describe("Computer Use on an extra sign-in", () => {
  test("works once the extra's usage is read, whatever the standard one is at", async () => {
    await twoAnthropicAccounts();
    setRoutingUsage("anthropic", { trackingStatus: "tracked", balanceStatus: "exhausted" });
    expect(resolveWindowEngine(windowSession)).toMatchObject({
      usable: false,
      reason: expect.stringContaining("has not been read yet"),
    });
    reply = () => Response.json({ five_hour: { utilization: 12 } });
    await confirmWindowQuota(windowSession);
    expect(sent.map(({ authorization }) => authorization)).toEqual(["Bearer extra-access"]);
    expect(resolveWindowEngine(windowSession)).toMatchObject({ usable: true });
  });

  test("names the real reason when it refuses", async () => {
    const id = await twoAnthropicAccounts();
    setRoutingUsage(sessionQuotaAccount(EXTRA, "anthropic"), {
      trackingStatus: "tracked",
      balanceStatus: "exhausted",
    });
    expect(resolveWindowEngine(windowSession).reason).toContain("out of quota");
    await removeExtraSignIn("anthropic", id);
    expect(resolveWindowEngine(windowSession).reason).toContain("was removed");
  });
});
