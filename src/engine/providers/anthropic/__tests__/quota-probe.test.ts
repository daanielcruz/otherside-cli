import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { buildResumedSession } from "@/boot/startup-session.ts";
import * as authModule from "@/engine/providers/anthropic/auth.ts";
import { STANDARD_SIGN_IN } from "@/engine/providers/anthropic/request-sign-in.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import type { AnthropicApiKeyCreds, AnthropicTokens } from "@/kernel/storage/credentials.ts";
import * as credentialsModule from "@/kernel/storage/credentials.ts";
import { anthropicUserIdMetadata } from "../metadata.ts";
import { probeQuotaStatus } from "../quota-probe.ts";

type ResumedSessionBroker = Parameters<typeof buildResumedSession>[0]["broker"];

function makeAnthropicBroker(): ResumedSessionBroker {
  return {
    read: () => ({
      provider: "anthropic",
      model: "claude-opus-5-5",
      effort: "high",
      fastMode: false,
      permissionMode: "accept-edits",
    }),
  } as ResumedSessionBroker;
}

function makeOAuthTokens(): AnthropicTokens {
  return {
    accessToken: "token-123",
    refreshToken: "refresh-123",
    expiresAt: Date.now() + 3_600_000,
  };
}

const realCredentials = { ...credentialsModule };
const realAuthModule = { ...authModule };

let mockCreds: AnthropicTokens | AnthropicApiKeyCreds | null = null;
mock.module("@/kernel/storage/credentials.ts", () => ({
  ...realCredentials,
  loadFor: async (slug: Parameters<typeof realCredentials.loadFor>[0]) => {
    if (slug === "anthropic") return mockCreds;
    return realCredentials.loadFor(slug);
  },
  loadAll: async () => {
    const { anthropic: _stored, ...others } = await realCredentials.loadAll();
    return mockCreds ? { ...others, anthropic: mockCreds } : others;
  },
}));

const mockAuthHeader = "Bearer token-123";
mock.module("@/engine/providers/anthropic/auth.ts", () => ({
  ...realAuthModule,
  authorizationHeader: async () => {
    return mockAuthHeader;
  },
}));

afterAll(() => {
  mock.module("@/kernel/storage/credentials.ts", () => realCredentials);
  mock.module("@/engine/providers/anthropic/auth.ts", () => realAuthModule);
});

describe("quota-probe", () => {
  const originalFetch = global.fetch;
  let fetchCalls: Array<{ url: string; init: RequestInit | undefined }> = [];

  beforeEach(() => {
    fetchCalls = [];
    mockCreds = null;
    global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
      fetchCalls.push({ url: url instanceof Request ? url.url : String(url), init });
      return Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: new Headers({
            "anthropic-ratelimit-unified-status": "allowed",
            "anthropic-ratelimit-unified-reset": "123456",
          }),
        }),
      );
    }) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("should serialize the request body correctly", async () => {
    mockCreds = makeOAuthTokens();

    const broker = makeAnthropicBroker();

    await probeQuotaStatus(null, broker);

    expect(fetchCalls.length).toBe(1);
    const call = fetchCalls[0]!;
    expect(call.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    const init = call.init;
    if (!init) throw new Error("missing fetch init");
    expect(init.method).toBe("POST");

    const requestBody = init.body;
    if (typeof requestBody !== "string") throw new Error("request body was not a string");

    const parsedBody = JSON.parse(requestBody);
    expect(parsedBody.max_tokens).toBe(1);
    expect(parsedBody.messages).toEqual([{ role: "user", content: "quota" }]);

    const keys = Object.keys(parsedBody);
    expect(keys).toEqual(["model", "max_tokens", "messages", "metadata"]);

    const userIdObj = JSON.parse(parsedBody.metadata.user_id);
    const sessionId = userIdObj.session_id;

    const expected = JSON.stringify({
      model: "claude-haiku-4-5-20251001",
      max_tokens: 1,
      messages: [{ role: "user", content: "quota" }],
      metadata: {
        user_id: anthropicUserIdMetadata(sessionId, STANDARD_SIGN_IN),
      },
    });
    expect(requestBody).toBe(expected);
  });

  it("sends the quota request beta list in order", async () => {
    mockCreds = makeOAuthTokens();

    await probeQuotaStatus(null, makeAnthropicBroker());

    expect(fetchCalls.length).toBe(1);
    const headers = new Headers(fetchCalls[0]!.init?.headers);
    expect(headers.get("anthropic-beta")).toBe(
      "oauth-2025-04-20,interleaved-thinking-2025-05-14,redact-thinking-2026-02-12,context-management-2025-06-27,prompt-caching-scope-2026-01-05",
    );
  });

  it("should block request if api-key account", async () => {
    mockCreds = {
      apiKey: "sk-ant-123",
    };

    const broker = makeAnthropicBroker();

    await probeQuotaStatus(null, broker);

    expect(fetchCalls.length).toBe(0);
  });

  it("should not trigger probe in print mode", async () => {
    mockCreds = makeOAuthTokens();

    const broker = makeAnthropicBroker();

    await buildResumedSession({
      effectiveResumeId: null,
      resumeRecords: [],
      resumeRecordsArePartial: false,
      resumeUsageRecords: [],
      chainHead: null,
      isResume: false,
      broker,
      cfg: DEFAULT_CONFIG,
      isPrint: true,
    });

    expect(fetchCalls.length).toBe(0);
  });

  it("should trigger probe in non-print mode", async () => {
    mockCreds = makeOAuthTokens();

    const broker = makeAnthropicBroker();

    await buildResumedSession({
      effectiveResumeId: null,
      resumeRecords: [],
      resumeRecordsArePartial: false,
      resumeUsageRecords: [],
      chainHead: null,
      isResume: false,
      broker,
      cfg: DEFAULT_CONFIG,
      isPrint: false,
    });

    // Wait for the fire-and-forget probe request to be made
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(fetchCalls.length).toBe(1);
  });
});
