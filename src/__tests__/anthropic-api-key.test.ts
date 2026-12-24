import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountFingerprint } from "@/engine/providers/_shared/account-identity.ts";
import {
  Auth,
  authorizationHeader,
  forceRefreshTokens,
  messagesAuthHeaders,
} from "@/engine/providers/anthropic/auth.ts";
import { anthropicUserIdMetadata } from "@/engine/providers/anthropic/metadata.ts";
import { probeQuotaStatus } from "@/engine/providers/anthropic/quota-probe.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { anthropicStream } from "@/engine/providers/anthropic/stream.ts";
import { buildAnthropicMessages } from "@/engine/providers/anthropic/translate.ts";
import { fetchAnthropicUsage } from "@/engine/providers/anthropic/usage.ts";
import { connectVoice } from "@/engine/providers/anthropic/voice.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  providerUsagePayload,
  refreshProviderQuota,
  resetQuotaRefreshMetaForTests,
} from "@/engine/providers/quota-refresh.ts";
import * as providers from "@/engine/providers/registry.ts";
import { searchAnthropic } from "@/engine/tools/anthropic.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { assembleProviderTurn } from "@/engine/translator/assemble.ts";
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  hasConfiguredProviderCredential,
  loadAll,
  loadFor,
  saveFor,
} from "@/kernel/storage/credentials.ts";
import { stripAnsi } from "@/terminal-runtime";
import { providerCredentialDisplay } from "@/ui/panels/config/rows.ts";
import { buildProviderRows } from "@/ui/panels/login/flow.ts";
import { createUsagePanel } from "@/ui/panels/usage/string-view.ts";

const originalFetch = globalThis.fetch;
const environmentKeys = [
  "OTHERSIDE_CONFIG_DIR",
  "OTHERSIDE_EPHEMERAL_SESSIONS_DIR",
  "ANTHROPIC_API_KEY",
  "OTHERSIDE_ANTHROPIC_API_KEY",
  "ANTHROPIC_WORKSPACE_ID",
  "OTHERSIDE_ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_CUSTOM_HEADERS",
] as const;
let savedEnvironment: Array<string | undefined>;
let root: string;
const apiKey = "fixture-anthropic-api-key";
const accountUuid = "11111111-2222-4333-8444-555555555555";
const oauthCredential = () => ({
  accessToken: "fixture-access-token",
  refreshToken: "fixture-refresh-token",
  expiresAt: Date.now() + 3_600_000,
  scopes: ["user:inference", "user:profile"],
  accountUuid,
});

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-sonnet-5-5",
    effort: "high",
    permissionMode: "default",
    sessionId: "api-key-fixture-session",
    cwd: root,
    agentic: true,
    ...overrides,
  };
}

beforeAll(() => {
  registerAllProviders();
  registerAllBuiltins();
});

beforeEach(() => {
  savedEnvironment = environmentKeys.map((key) => process.env[key]);
  root = mkdtempSync(join(tmpdir(), "anthropic-api-key-"));
  process.env.OTHERSIDE_CONFIG_DIR = root;
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = root;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.OTHERSIDE_ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_WORKSPACE_ID;
  delete process.env.OTHERSIDE_ANTHROPIC_WORKSPACE_ID;
  delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  resetQuotaRefreshMetaForTests();
  setFetch(async () => {
    throw new Error("Unexpected network request");
  });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  environmentKeys.forEach((key, index) => {
    const value = savedEnvironment[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
  removeScratch(root);
});

function setFetch(
  handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): void {
  globalThis.fetch = Object.assign(mock(handler), { preconnect: originalFetch.preconnect });
}

function completionStream(): Response {
  return new Response(
    [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fixture"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Completed fixture request."}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("Anthropic API key authentication", () => {
  it("loads stored keys without expiry, bearer conversion or refresh", async () => {
    await saveFor("anthropic", { apiKey });
    const credential = await Auth.load();
    expect(credential).toEqual({ kind: "api_key", raw: { apiKey } });
    if (!credential) throw new Error("Expected stored API key credentials");
    expect(Auth.isExpired(credential)).toBe(false);
    expect(await Auth.refresh(credential)).toEqual(credential);
    await expect(forceRefreshTokens(STANDARD_SIGN_IN)).rejects.toThrow("cannot be refreshed");
    await expect(authorizationHeader(STANDARD_SIGN_IN)).rejects.toThrow("requires OAuth");
    expect(globalThis.fetch).toHaveBeenCalledTimes(0);
  });

  it("prefers the namespaced environment key, then the standard key, without persisting either", async () => {
    const stored = oauthCredential();
    await saveFor("anthropic", stored);
    process.env.ANTHROPIC_API_KEY = "fixture-standard-key";
    process.env.OTHERSIDE_ANTHROPIC_API_KEY = " fixture-namespaced-key ";
    expect(await Auth.load()).toEqual({
      kind: "api_key",
      raw: { apiKey: "fixture-namespaced-key" },
    });
    delete process.env.OTHERSIDE_ANTHROPIC_API_KEY;
    expect(await Auth.load()).toEqual({ kind: "api_key", raw: { apiKey: "fixture-standard-key" } });
    expect(await loadFor("anthropic")).toEqual(stored);
    expect(hasConfiguredProviderCredential({}, "anthropic")).toBe(true);
    expect(buildProviderRows({}).find((row) => row.id === "anthropic")?.signedIn).toBe(true);
    expect(providerCredentialDisplay("anthropic", {}).value).toBe("API key configured");
    expect(JSON.stringify(providerCredentialDisplay("anthropic", {}))).not.toContain(
      "fixture-standard-key",
    );
  });

  it("loads a stored workspace and allows explicit environment overrides without saving them", async () => {
    const stored = { apiKey, workspaceId: " wrkspc_fixture_stored " };
    await saveFor("anthropic", stored);
    expect(await Auth.load()).toEqual({
      kind: "api_key",
      raw: { apiKey, workspaceId: "wrkspc_fixture_stored" },
    });
    process.env.ANTHROPIC_WORKSPACE_ID = " wrkspc_fixture_standard ";
    expect((await Auth.load())?.raw).toEqual({ apiKey, workspaceId: "wrkspc_fixture_standard" });
    process.env.OTHERSIDE_ANTHROPIC_WORKSPACE_ID = " wrkspc_fixture_namespaced ";
    expect((await Auth.load())?.raw).toEqual({ apiKey, workspaceId: "wrkspc_fixture_namespaced" });
    expect(await loadFor("anthropic")).toEqual(stored);
  });

  it("does not inherit a stored workspace when the environment selects another key", async () => {
    await saveFor("anthropic", { apiKey, workspaceId: "wrkspc_fixture_stored" });
    process.env.ANTHROPIC_API_KEY = "fixture-environment-key";
    expect((await Auth.load())?.raw).toEqual({ apiKey: "fixture-environment-key" });
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_fixture_environment";
    expect((await Auth.load())?.raw).toEqual({
      apiKey: "fixture-environment-key",
      workspaceId: "wrkspc_fixture_environment",
    });
  });

  it("does not attach an environment workspace to OAuth requests", async () => {
    const tokens = oauthCredential();
    await saveFor("anthropic", tokens);
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_fixture_environment";
    expect((await Auth.load())?.raw).toEqual(tokens);
    const headers = new Headers(
      messagesAuthHeaders(
        { kind: "oauth", credential: tokens },
        { "Content-Type": "application/json" },
      ),
    );
    expect(headers.has("anthropic-workspace-id")).toBe(false);
    expect(headers.get("authorization")).toBe(`Bearer ${tokens.accessToken}`);
  });

  it("lets a custom header supply the workspace for a key that has none", () => {
    const extra = { "Anthropic-Workspace-Id": "wrkspc_fixture_custom" };
    const headers = new Headers(
      messagesAuthHeaders({ kind: "api_key", credential: { apiKey } }, extra),
    );
    expect(headers.get("anthropic-workspace-id")).toBe("wrkspc_fixture_custom");
  });

  it("prefers the selected workspace over an injected one", () => {
    const extra = { "Anthropic-Workspace-Id": "wrkspc_fixture_injected" };
    const headers = new Headers(
      messagesAuthHeaders(
        {
          kind: "api_key",
          credential: { apiKey, workspaceId: "wrkspc_fixture_selected" },
        },
        extra,
      ),
    );
    expect(headers.get("anthropic-workspace-id")).toBe("wrkspc_fixture_selected");
  });

  it("rejects an invalid workspace before opening a connection", async () => {
    process.env.ANTHROPIC_API_KEY = apiKey;
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_fixture\r\ninjected: value";
    const run = async () => {
      for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
      }
    };
    await expect(run()).rejects.toThrow("Invalid Anthropic workspace ID");
    expect(globalThis.fetch).toHaveBeenCalledTimes(0);
  });

  it("does not overwrite a selected API key when an earlier OAuth refresh completes", async () => {
    await saveFor("anthropic", oauthCredential());
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const refreshing = new Promise<void>((resolve) => {
      started = resolve;
    });
    setFetch(async () => {
      started();
      await pending;
      return Response.json({
        access_token: "fixture-new-token",
        refresh_token: "fixture-new-refresh",
        expires_in: 3600,
        scope: "user:inference",
      });
    });
    const refresh = forceRefreshTokens(STANDARD_SIGN_IN);
    await refreshing;
    await saveFor("anthropic", { apiKey });
    release();
    await expect(refresh).rejects.toThrow("credentials changed during OAuth refresh");
    expect(await loadFor("anthropic")).toEqual({ apiKey });
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  for (const requestKind of ["main", "subagent", "auxiliary"] as const) {
    it(`signs ${requestKind} harness requests with the API key and selected workspace`, async () => {
      const workspaceId = "wrkspc_fixture_harness";
      await saveFor("anthropic", { apiKey, workspaceId });
      const ctx = context({
        ...(requestKind === "subagent" ? { isForkChild: true, agentOwnerId: "fixture-agent" } : {}),
        ...(requestKind === "auxiliary" ? { agentic: false, cacheRole: "title" } : {}),
      });
      let sentHeaders = new Headers();
      let sentBody = "";
      setFetch(async (_input, init) => {
        sentHeaders = new Headers(init?.headers);
        sentBody = String(init?.body);
        return completionStream();
      });
      const provider = providers.get("anthropic");
      const turn = assembleProviderTurn({
        ctx,
        provider,
        messages: [
          { role: "user", content: [{ type: "text", text: "Complete a fixture check." }] },
        ],
        injections: makeQueue(),
        config: DEFAULT_CONFIG,
        currentDate: "2026-01-01",
        gitStatus: "On branch fixture",
      });
      const body = provider.translateRequest(ctx, turn.messages, turn.tools);
      const events = [];
      for await (const event of provider.startStreamAttempt(ctx, body).events) events.push(event);
      expect(events.length).toBeGreaterThan(0);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(sentHeaders.get("x-api-key")).toBe(apiKey);
      expect(sentHeaders.get("anthropic-workspace-id")).toBe(workspaceId);
      expect(sentHeaders.has("authorization")).toBe(false);
      expect(sentHeaders.get("anthropic-version")).toBe("2023-06-01");
      expect(sentHeaders.get("anthropic-beta")).not.toContain("oauth-2025-04-20");
      expect(sentHeaders.get("anthropic-beta")).toContain("interleaved-thinking-2025-05-14");
      expect(sentHeaders.get("x-claude-code-request-class")).toBe(requestKind);
      expect(sentHeaders.has("x-stainless-lang")).toBe(true);
      expect(sentBody).not.toContain(apiKey);
      expect(JSON.parse(JSON.parse(sentBody).metadata.user_id).account_uuid).toBe("");
    });
  }

  it("signs Messages from the environment without stored credentials", async () => {
    process.env.ANTHROPIC_API_KEY = apiKey;
    let headers = new Headers();
    setFetch(async (_input, init) => {
      headers = new Headers(init?.headers);
      return completionStream();
    });
    for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
    }
    expect(headers.get("x-api-key")).toBe(apiKey);
    expect(headers.has("authorization")).toBe(false);
    expect(headers.get("anthropic-beta")).not.toContain("oauth-2025-04-20");
    expect(await loadFor("anthropic")).toBeNull();
  });

  for (const source of ["stored", "environment"] as const) {
    for (const endpoint of ["messages", "websearch"] as const) {
      it(`sends a ${source} workspace header for ${endpoint}`, async () => {
        const workspaceId = "wrkspc_fixture_selected";
        if (source === "stored") await saveFor("anthropic", { apiKey, workspaceId });
        else {
          process.env.ANTHROPIC_API_KEY = apiKey;
          process.env.ANTHROPIC_WORKSPACE_ID = workspaceId;
        }
        let headers = new Headers();
        let sentBody = "";
        setFetch(async (_input, init) => {
          headers = new Headers(init?.headers);
          sentBody = String(init?.body);
          if (headers.get("anthropic-workspace-id") !== workspaceId) {
            return Response.json(
              { error: { type: "invalid_request_error", message: "Workspace required" } },
              { status: 400 },
            );
          }
          return completionStream();
        });
        if (endpoint === "websearch") {
          await searchAnthropic(
            { query: "fixture", allowedDomains: [], blockedDomains: [] },
            context(),
          );
        } else {
          for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
          }
        }
        expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        expect(headers.get("anthropic-workspace-id")).toBe(workspaceId);
        expect(headers.get("x-api-key")).toBe(apiKey);
        expect(headers.has("authorization")).toBe(false);
        expect(sentBody).not.toContain(apiKey);
        expect(sentBody).not.toContain(workspaceId);
      });
    }
  }

  for (const endpoint of ["messages", "websearch"] as const) {
    it(`supplies the workspace through ANTHROPIC_CUSTOM_HEADERS for ${endpoint}`, async () => {
      process.env.ANTHROPIC_API_KEY = apiKey;
      process.env.ANTHROPIC_CUSTOM_HEADERS = [
        "anthropic-workspace-id: wrkspc_fixture_custom",
        "X-Fixture-Header: fixture-value",
      ].join("\n");
      let headers = new Headers();
      setFetch(async (_input, init) => {
        headers = new Headers(init?.headers);
        return completionStream();
      });
      if (endpoint === "websearch") {
        await searchAnthropic(
          { query: "fixture", allowedDomains: [], blockedDomains: [] },
          context(),
        );
      } else {
        for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
        }
      }
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(headers.get("anthropic-workspace-id")).toBe("wrkspc_fixture_custom");
      expect(headers.get("x-fixture-header")).toBe("fixture-value");
      expect(headers.get("x-api-key")).toBe(apiKey);
    });
  }

  it("keeps the selected workspace over a custom one and never adopts a custom credential", async () => {
    await saveFor("anthropic", { apiKey, workspaceId: "wrkspc_fixture_selected" });
    process.env.ANTHROPIC_CUSTOM_HEADERS = [
      "anthropic-workspace-id: wrkspc_fixture_custom",
      "Authorization: Bearer fixture-injected",
      "x-api-key: fixture-injected-key",
    ].join("\r\n");
    let headers = new Headers();
    setFetch(async (_input, init) => {
      headers = new Headers(init?.headers);
      return completionStream();
    });
    for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
    }
    expect(headers.get("anthropic-workspace-id")).toBe("wrkspc_fixture_selected");
    expect(headers.get("x-api-key")).toBe(apiKey);
    expect(headers.has("authorization")).toBe(false);
  });

  it("names the fix when an organization key arrives without a workspace", async () => {
    await saveFor("anthropic", { apiKey });
    const body = JSON.stringify({
      type: "error",
      error: {
        type: "invalid_request_error",
        message:
          "This API key is not scoped to a workspace, so this request must include the anthropic-workspace-id header with the ID of the workspace to use. Add the header, or use an API key that is scoped to a workspace.",
      },
    });
    setFetch(async () => new Response(body, { status: 400 }));
    const error = await (async () => {
      for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
      }
    })().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ProviderHttpError);
    expect(String(error)).toContain("/login → Anthropic");
    expect(String(error)).toContain("ANTHROPIC_WORKSPACE_ID");
    expect(String(error)).toContain("ANTHROPIC_CUSTOM_HEADERS");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it("preserves an API key rejection for the retry policy without refreshing or exposing the key", async () => {
    await saveFor("anthropic", { apiKey });
    setFetch(async () => new Response(`Rejected ${apiKey}`, { status: 401 }));
    const run = async () => {
      for await (const _chunk of anthropicStream(context(), {}, new AbortController().signal)) {
      }
    };
    const failure = await run().catch((error: unknown) => error);
    expect(failure).toMatchObject({ status: 401, body: "Rejected [redacted]" });
    expect(String(failure)).not.toContain(apiKey);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(await loadFor("anthropic")).toEqual({ apiKey });
  });

  it("fails API key web search 401 without retrying or echoing the response", async () => {
    await saveFor("anthropic", { apiKey });
    setFetch(async () => new Response(apiKey, { status: 401 }));
    const error = await searchAnthropic(
      { query: "fixture", allowedDomains: [], blockedDomains: [] },
      context(),
    ).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toContain("API key rejected");
    expect(String(error)).not.toContain(apiKey);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  for (const method of ["api_key", "oauth"] as const) {
    it(`uses exclusive ${method} headers for web search`, async () => {
      await saveFor("anthropic", method === "api_key" ? { apiKey } : oauthCredential());
      let headers = new Headers();
      setFetch(async (_input, init) => {
        headers = new Headers(init?.headers);
        return completionStream();
      });
      await searchAnthropic(
        { query: "fixture query", allowedDomains: [], blockedDomains: [] },
        context(),
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
      expect(headers.has("authorization")).toBe(method === "oauth");
      expect(headers.has("x-api-key")).toBe(method === "api_key");
      expect(headers.get("anthropic-beta")?.includes("oauth-2025-04-20")).toBe(method === "oauth");
    });
  }

  for (const source of ["stored", "environment"] as const) {
    it(`makes zero usage, periodic quota or probe requests for a ${source} API key`, async () => {
      if (source === "stored") await saveFor("anthropic", { apiKey });
      else {
        await saveFor("anthropic", oauthCredential());
        process.env.ANTHROPIC_API_KEY = apiKey;
      }
      expect(await fetchAnthropicUsage()).toBeNull();
      await probeQuotaStatus(null, {
        read: () => ({ provider: "anthropic", permissionMode: "default" }),
      });
      expect(await refreshProviderQuota("anthropic", { force: true })).toEqual({
        ok: true,
        source: "unsupported",
        data: null,
      });
      expect(await providerUsagePayload("anthropic")).toBeNull();
      expect(globalThis.fetch).toHaveBeenCalledTimes(0);
    });
  }

  it("keeps key provenance separate from OAuth account metadata", async () => {
    await saveFor("anthropic", oauthCredential());
    expect(accountFingerprint("anthropic")).toBe(accountUuid);
    expect(
      JSON.parse(anthropicUserIdMetadata("fixture-session", STANDARD_SIGN_IN)).account_uuid,
    ).toBe(accountUuid);
    await saveFor("anthropic", { apiKey });
    const fingerprint = accountFingerprint("anthropic");
    expect(fingerprint).toMatch(/^api-key:[a-f0-9]{16}$/);
    expect(fingerprint).not.toContain(apiKey);
    const metadata = anthropicUserIdMetadata("fixture-session", STANDARD_SIGN_IN);
    expect(JSON.parse(metadata).account_uuid).toBe("");
    expect(metadata).not.toContain(fingerprint);
    expect(metadata).not.toContain(apiKey);
    process.env.ANTHROPIC_API_KEY = "fixture-second-key";
    expect(accountFingerprint("anthropic")).not.toBe(fingerprint);
  });

  it("replays thinking only for the API key that produced it", async () => {
    await saveFor("anthropic", { apiKey });
    const messages: Message[] = [
      {
        role: "assistant",
        producedBy: "anthropic",
        producedModel: context().model,
        producedAccount: accountFingerprint("anthropic"),
        content: [
          { type: "thinking", text: "Fixture reasoning", signature: "A".repeat(420) },
          { type: "text", text: "Fixture response" },
        ],
      },
    ];
    const replay = () => JSON.stringify(buildAnthropicMessages(messages, context()));
    expect(replay()).toContain("Fixture reasoning");
    process.env.ANTHROPIC_API_KEY = "fixture-another-key";
    expect(replay()).not.toContain("Fixture reasoning");
    delete process.env.ANTHROPIC_API_KEY;
    await saveFor("anthropic", oauthCredential());
    expect(replay()).not.toContain("Fixture reasoning");
  });

  it("does not replay thinking in another workspace under the same key", async () => {
    await saveFor("anthropic", { apiKey, workspaceId: "wrkspc_fixture_first" });
    const fingerprint = accountFingerprint("anthropic");
    const messages: Message[] = [
      {
        role: "assistant",
        producedBy: "anthropic",
        producedModel: context().model,
        producedAccount: fingerprint,
        content: [
          { type: "thinking", text: "Workspace fixture reasoning", signature: "A".repeat(420) },
          { type: "text", text: "Fixture response" },
        ],
      },
    ];
    const replay = () => JSON.stringify(buildAnthropicMessages(messages, context()));
    expect(replay()).toContain("Workspace fixture reasoning");
    process.env.ANTHROPIC_WORKSPACE_ID = "wrkspc_fixture_second";
    expect(accountFingerprint("anthropic")).not.toBe(fingerprint);
    expect(replay()).not.toContain("Workspace fixture reasoning");
    expect(anthropicUserIdMetadata("fixture-session", STANDARD_SIGN_IN)).not.toContain(
      "wrkspc_fixture",
    );
    delete process.env.ANTHROPIC_WORKSPACE_ID;
    expect(accountFingerprint("anthropic")).toBe(fingerprint);
    expect(replay()).toContain("Workspace fixture reasoning");
  });

  it("rejects voice before opening an OAuth-only connection", async () => {
    await saveFor("anthropic", { apiKey });
    await expect(connectVoice({ onInterim() {}, onFinal() {}, onError() {} })).rejects.toThrow(
      "requires OAuth",
    );
    expect(globalThis.fetch).toHaveBeenCalledTimes(0);
  });

  it("shows local API usage without the OAuth plan panel or refresh", async () => {
    await saveFor("anthropic", { apiKey });
    const panel = createUsagePanel(() => {}, { initialTab: "anthropic" });
    panel.mount?.({
      requestRender() {},
      pushFocus() {},
      popFocus() {},
      terminalRows: () => 60,
    });
    try {
      const text = panel.render(100).map(stripAnsi).join("\n");
      expect(text).toContain("Live quota unavailable for this account.");
      expect(text).not.toContain("subscription plans");
      expect(text).not.toContain("Loading usage");
      expect(text).not.toContain("refresh");
      expect(text).toContain("0 tokens");
      expect(text).toContain("Anthropic");
      expect(globalThis.fetch).toHaveBeenCalledTimes(0);
    } finally {
      panel.unmount?.();
    }
    expect(await loadAll()).toEqual({ anthropic: { apiKey } });
  });
});
