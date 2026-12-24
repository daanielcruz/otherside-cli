import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchCodexUsage } from "@/engine/providers/codex/usage.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";

const REFUSED_ACCESS = "fixture-refused-access";
const EXPIRED_BODY = JSON.stringify({
  error: { message: "Your authentication token has expired.", code: "token_expired" },
});
const USAGE_BODY = {
  plan_type: "pro",
  rate_limit: {
    primary_window: { used_percent: 12, limit_window_seconds: 604_800, reset_at: 4_000_000_000 },
  },
};

interface SentRequest {
  url: string;
  authorization: string;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

function farFuture(): number {
  return Date.now() + 24 * 60 * 60_000;
}

function renewedAccessToken(): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(farFuture() / 1000) })).toString(
    "base64url",
  );
  return `h.${payload}.s`;
}

/** Answers the token endpoint with a renewed pair and the usage endpoint with `usageReplies` in turn. */
function serve(usageReplies: (() => Response)[], renewed: string): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, authorization: new Headers(init?.headers).get("Authorization") ?? "" });
    if (url.includes("/oauth/token")) {
      return Response.json({ access_token: renewed, refresh_token: "fixture-renewed-refresh" });
    }
    const reply = usageReplies.shift();
    if (reply === undefined) throw new Error(`unexpected request to ${url}`);
    return reply();
  }) as typeof fetch;
}

const usageRequests = (): SentRequest[] => sent.filter((request) => request.url.includes("/usage"));
const renewals = (): SentRequest[] =>
  sent.filter((request) => request.url.includes("/oauth/token"));

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "codex-usage-renewal-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
  await saveFor("codex", {
    accessToken: REFUSED_ACCESS,
    refreshToken: "fixture-refresh",
    accountId: "fixture-account",
    expiresAt: farFuture(),
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("fetchCodexUsage token renewal", () => {
  it("renews the token once on a 401 and reads usage with the renewed token", async () => {
    const renewed = renewedAccessToken();
    serve(
      [() => new Response(EXPIRED_BODY, { status: 401 }), () => Response.json(USAGE_BODY)],
      renewed,
    );

    const usage = await fetchCodexUsage();

    expect(usage?.primary?.utilization).toBe(12);
    expect(renewals()).toHaveLength(1);
    expect(usageRequests().map((request) => request.authorization)).toEqual([
      `Bearer ${REFUSED_ACCESS}`,
      `Bearer ${renewed}`,
    ]);
    expect(credentialsSnapshot().codex).toMatchObject({ accessToken: renewed });
  });

  it("surfaces a second 401 as the auth failure without renewing again", async () => {
    serve(
      [
        () => new Response(EXPIRED_BODY, { status: 401 }),
        () => new Response(EXPIRED_BODY, { status: 401 }),
      ],
      renewedAccessToken(),
    );

    await expect(fetchCodexUsage()).rejects.toThrow(/^HTTP 401: .*token_expired/);
    expect(renewals()).toHaveLength(1);
    expect(usageRequests()).toHaveLength(2);
  });

  it("surfaces the 401 without a retry when no different token can be had", async () => {
    serve([() => new Response(EXPIRED_BODY, { status: 401 })], REFUSED_ACCESS);

    await expect(fetchCodexUsage()).rejects.toThrow(/^HTTP 401: /);
    expect(usageRequests()).toHaveLength(1);
  });
});
