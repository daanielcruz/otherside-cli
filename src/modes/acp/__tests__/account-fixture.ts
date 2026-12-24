import { mock } from "bun:test";
import type { ValidationHandler } from "@/engine/contract/login.ts";
import { getProviderConfig, listProviderConfigs } from "@/engine/contract/registry.ts";
import { runPkceFlow } from "@/engine/providers/_shared/oauth/handle.ts";
import { setQuotaRefresherForTests } from "@/engine/providers/quota-refresh.ts";
import { DEVICE_AUTH_URL, OAUTH_TOKEN_URL } from "@/engine/providers/xai/fingerprint.ts";
import {
  replaceProviderQuotaObservations,
  setRoutingUsage,
} from "@/engine/session/usage/limits.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const secret = "fixture-private-material-48291";
const scenario = process.env.OTHERSIDE_ACP_LOGIN_SCENARIO;
const endpoint = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === "/device")
      return Response.json({
        device_code: secret,
        user_code: "PUBLIC-CODE",
        verification_uri: `${endpoint.url}verify`,
        expires_in: 60,
      });
    if (path === "/device-token") {
      if (scenario === "device-failure")
        return Response.json(
          { error: "access_denied", error_description: secret },
          { status: 400 },
        );
      if (scenario === "device-expiry")
        return Response.json(
          { error: "expired_token", error_description: secret },
          { status: 400 },
        );
      if (scenario === "device-pending")
        return Response.json({ error: "authorization_pending" }, { status: 400 });
      return Response.json({ access_token: secret, refresh_token: secret, expires_in: 3600 });
    }
    if (path === "/usage") return Response.json({ level: "Fixture plan" });
    if (path === "/token") {
      const form = await request.formData();
      process.send?.({
        kind: "provider-request",
        operation: "exchange",
        verifier: form.get("code_verifier"),
      });
      if (scenario === "slow-exchange") await new Promise((resolve) => setTimeout(resolve, 200));
      if (scenario === "exchange")
        return new Response(`Provider response contains ${secret}`, { status: 400 });
      return Response.json({ accessToken: secret, refreshToken: secret, expiresAt: 4e12 });
    }
    return new Response("Fixture authorization");
  },
});
endpoint.unref();
process.on("exit", () => endpoint.stop(true));
const originalFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    const replacements: Record<string, string> = {
      [DEVICE_AUTH_URL]: `${endpoint.url}device`,
      [OAUTH_TOKEN_URL]: `${endpoint.url}device-token`,
    };
    const target = replacements[url] ?? url;
    if (new URL(target).hostname !== "127.0.0.1")
      throw new Error("Network is restricted to the local account fixture.");
    return originalFetch(target, init);
  },
  { preconnect: originalFetch.preconnect },
);
const config = getProviderConfig("codex");
if (!config) throw new Error("Missing fixture provider");
Object.assign(config, {
  beginLogin: {
    kind: "oauth_pkce",
    begin: (signal?: AbortSignal) =>
      runPkceFlow({
        providerLabel: "Fixture",
        callbackPath: "/callback",
        portStart: 0,
        portEnd: 1,
        ports: [0],
        redirectUriHost: "127.0.0.1",
        signal,
        ...(scenario === "expiry" ? { timeoutMs: 50 } : {}),
        buildAuthorizeUrl: ({ challenge, state, redirectUri }) => {
          const url = new URL("authorize", endpoint.url);
          url.searchParams.set("state", state);
          url.searchParams.set("code_challenge", challenge);
          url.searchParams.set("redirect_uri", redirectUri);
          return url.href;
        },
        exchange: async ({ code, verifier, signal }) => {
          const response = await fetch(`${endpoint.url}token`, {
            method: "POST",
            body: new URLSearchParams({ code, code_verifier: verifier }),
            signal,
          });
          if (!response.ok) throw new Error(await response.text());
          await saveFor(
            "codex",
            { accessToken: secret, refreshToken: secret, expiresAt: 4e12 },
            signal,
          );
        },
      }),
  },
});

if (scenario === "verification" && config.beginLogin)
  Object.assign(config.beginLogin, {
    finalizeLogin: async ({
      onValidation,
      signal,
    }: {
      onValidation: ValidationHandler;
      signal?: AbortSignal;
    }) => {
      const intent = await onValidation(`${endpoint.url}verify`, secret);
      signal?.throwIfAborted();
      if (intent !== "verify") throw new Error(secret);
      return "ok";
    },
  });

mock.module("@/kernel/std/browser.ts", () => ({
  openBrowser: async () => {
    process.send?.({ kind: "provider-request", operation: "browser-open" });
  },
}));

process.on("message", (message: unknown) => {
  if (message !== "account-usage-burst") return;
  for (const utilizationPct of [70, 71, 72])
    setRoutingUsage("xai", {
      trackingStatus: "tracked",
      utilizationPct,
      balanceStatus: "unknown",
      observedAtEpochMs: Date.now(),
    });
  process.send?.({ kind: "provider-request", operation: "usage-burst" });
});

for (const config of listProviderConfigs()) {
  const id = config.provider.id;
  setQuotaRefresherForTests(id, {
    fetch: async () => {
      process.send?.({ kind: "provider-request", operation: "usage", provider: id });
      return (await fetch(`${endpoint.url}usage`)).json();
    },
    apply: () => {
      for (const utilizationPct of [84, 85, 86])
        replaceProviderQuotaObservations(id, [
          {
            scopeKey: "five_hour",
            displayLabel: "Session",
            applicability: { type: "global" },
            warning: { severity: "warning", message: "Usage is approaching its limit." },
            routing: {
              utilizationPct,
              trackingStatus: "tracked",
              balanceStatus: "unknown",
              observedAtEpochMs: Date.now(),
              resetsAtEpochMs: Date.now() + 3600000,
            },
          },
        ]);
    },
  });
}
