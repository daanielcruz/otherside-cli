import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fetchAnthropicUsage } from "@/engine/providers/anthropic/usage.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { credentialsSnapshot, saveFor } from "@/kernel/storage/credentials.ts";

const REFUSED_ACCESS = "fixture-refused-access";
const RENEWED_ACCESS = "fixture-renewed-access";
const SCOPES = ["user:inference", "user:profile"];
const EXPIRED_BODY = JSON.stringify({
  type: "error",
  error: { type: "authentication_error", message: "OAuth token has expired." },
});
const USAGE_BODY = { five_hour: { utilization: 12, resets_at: "2026-07-03T01:29:59Z" } };

interface SentRequest {
  url: string;
  authorization: string;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

/** Answers the token endpoint with `renewed` and the usage endpoint with `usageReplies` in turn. */
function serve(usageReplies: (() => Response)[], renewed: string): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    sent.push({ url, authorization: new Headers(init?.headers).get("Authorization") ?? "" });
    if (url.includes("/oauth/token")) {
      return Response.json({
        access_token: renewed,
        refresh_token: "fixture-renewed-refresh",
        expires_in: 3600,
        scope: SCOPES.join(" "),
      });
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
  root = mkdtempSync(join(tmpdir(), "anthropic-usage-renewal-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
  await saveFor("anthropic", {
    accessToken: REFUSED_ACCESS,
    refreshToken: "fixture-refresh",
    expiresAt: Date.now() + 60 * 60_000,
    scopes: SCOPES,
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("fetchAnthropicUsage token renewal", () => {
  it("renews the token once on a 401 and reads usage with the renewed token", async () => {
    serve(
      [() => new Response(EXPIRED_BODY, { status: 401 }), () => Response.json(USAGE_BODY)],
      RENEWED_ACCESS,
    );

    const usage = await fetchAnthropicUsage();

    expect(usage?.fiveHour?.utilization).toBe(12);
    expect(renewals()).toHaveLength(1);
    expect(usageRequests().map((request) => request.authorization)).toEqual([
      `Bearer ${REFUSED_ACCESS}`,
      `Bearer ${RENEWED_ACCESS}`,
    ]);
    expect(credentialsSnapshot().anthropic).toMatchObject({ accessToken: RENEWED_ACCESS });
  });

  it("surfaces a second 401 as the auth failure without renewing again", async () => {
    serve(
      [
        () => new Response(EXPIRED_BODY, { status: 401 }),
        () => new Response(EXPIRED_BODY, { status: 401 }),
      ],
      RENEWED_ACCESS,
    );

    await expect(fetchAnthropicUsage()).rejects.toThrow(/^HTTP 401: .*authentication_error/);
    expect(renewals()).toHaveLength(1);
    expect(usageRequests()).toHaveLength(2);
  });
});
