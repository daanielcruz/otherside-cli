import { describe, expect, it } from "bun:test";
import {
  formatProviderError,
  parseRetryAfterHeader,
  resolveProviderError,
} from "@/engine/providers/_shared/provider-error.ts";
import { getRetryDelay, ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { StreamSilenceError } from "@/kernel/std/stream/idle-timeout.ts";
import { AccountVerificationError } from "@/kernel/std/types/error-meta.ts";

const ZAI_CONCURRENT_LIMIT =
  '{"type":"error","error":{"type":"rate_limit_error","code":"1302","message":"[1302][Rate limit reached for requests]"}}';

describe("provider error classification", () => {
  it("does not classify an HTML access rejection as expired credentials", () => {
    const body =
      '<html><head><meta name="viewport" content="width=device-width"/><style global>body{font-family:Arial}</style></head><body>Forbidden</body></html>';
    const error = new ProviderHttpError({
      provider: "codex",
      status: 403,
      body,
      headers: { "content-type": "text/html" },
    });
    const decision = classifyProviderError(error, { provider: "codex", model: "gpt-6.1-sol" });
    expect(decision).toMatchObject({ kind: "fail", failure: "rejected", status: 403 });
    expect(decision.message).toContain("HTML access-denied page");
    expect(decision.message).not.toContain("<html");
    expect(decision.message).not.toContain("font-family");
    expect(
      formatProviderError(
        resolveProviderError({ provider: "codex", status: 403, body: error.body }),
      ),
    ).not.toContain("auth (");
    expect(error.body).toBe(body);
  });

  it("names a confirmed browser challenge without automatically retrying it", () => {
    const result = resolveProviderError({
      provider: "codex",
      status: 403,
      body: "challenge",
      headers: new Headers({ "cf-mitigated": "challenge", "x-should-retry": "true" }),
    });
    expect(result).toMatchObject({
      class: "invalid_request",
      failure: "rejected",
      retryable: false,
    });
    expect(result.detail).toContain("browser challenge");
    expect(result.detail).not.toContain("Session expired");
  });

  it("preserves API authentication errors and JSON content mentioning HTML", () => {
    for (const body of [
      '{"error":{"type":"authentication_error","message":"Invalid token"}}',
      '{"error":{"message":"Input <html> is not allowed"}}',
    ]) {
      expect(resolveProviderError({ provider: "codex", status: 403, body })).toMatchObject({
        class: "auth",
        failure: "auth",
        retryable: false,
      });
    }
  });

  it("classifies Anthropic overload envelopes and retry headers", () => {
    const result = resolveProviderError({
      provider: "anthropic",
      model: "claude-fable-5-2",
      status: 529,
      body: '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      headers: { "retry-after": "1.5" },
    });

    expect(result).toMatchObject({
      class: "overloaded",
      retryable: true,
      retryAfterMs: 1500,
      provider: "anthropic",
      model: "claude-fable-5-2",
      detail: "Overloaded",
    });
  });

  it("classifies Codex usage limits as terminal quota", () => {
    const before = Date.now();
    const result = resolveProviderError({
      provider: "codex",
      status: 429,
      body: '{"error":{"type":"usage_limit_reached","message":"You have reached your usage limit","resets_in_seconds":3600}}',
    });

    expect(result.class).toBe("quota_exhausted");
    expect(result.retryable).toBe(false);
    expect(result.quotaResetEpochMs).toBeGreaterThanOrEqual(before + 3_599_000);
  });

  it("classifies xAI string error payloads as invalid requests", () => {
    const result = resolveProviderError({
      provider: "xai",
      body: '{"code":"invalid-argument","error":"Encrypted content could not be verified"}',
    });

    expect(result).toMatchObject({
      class: "invalid_request",
      retryable: false,
      status: 400,
      detail: "Encrypted content could not be verified",
    });
  });

  it("classifies Gemini short resource windows as retryable rate limits", () => {
    const result = resolveProviderError({
      provider: "gemini",
      status: 429,
      body: JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "Per-minute capacity reached",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.QuotaFailure",
              violations: [{ quotaId: "GenerateRequestsPerMinute" }],
            },
            { retryDelay: "1.25s" },
          ],
        },
      }),
    });

    expect(result).toMatchObject({
      class: "rate_limit",
      retryable: true,
      retryAfterMs: 1250,
    });
  });

  it("keeps the captured Z.AI concurrent rejection retryable", () => {
    const result = resolveProviderError({
      provider: "zai",
      status: 429,
      body: ZAI_CONCURRENT_LIMIT,
      headers: {
        "anthropic-ratelimit-unified-status": "rejected",
        "x-should-retry": "true",
        "retry-after": "38",
      },
    });

    expect(result).toMatchObject({
      class: "rate_limit",
      retryable: true,
      retryAfterMs: 38_000,
    });
  });

  it("classifies DeepSeek HTTP 503 as overloaded", () => {
    const result = resolveProviderError({
      provider: "deepseek",
      status: 503,
      body: '{"error":{"message":"Service temporarily unavailable"}}',
    });

    expect(result).toMatchObject({ class: "overloaded", retryable: true });
  });

  it("classifies Kimi HTTP server failures", () => {
    const result = resolveProviderError({
      provider: "kimi",
      status: 503,
      body: '{"error":{"message":"Service temporarily unavailable"}}',
    });

    expect(result).toMatchObject({ class: "server", retryable: true });
  });

  it("classifies MiniMax concurrency code 2062 as retryable", () => {
    const result = resolveProviderError({
      provider: "minimax",
      status: 429,
      body: '{"error":{"message":"Too many requests","code":"2062"}}',
    });

    expect(result).toMatchObject({ class: "rate_limit", retryable: true });
  });

  it("classifies OpenAI-compatible context failures", () => {
    const result = resolveProviderError({
      provider: "openai",
      body: '{"error":{"code":"context_length_exceeded","message":"Maximum context length exceeded"}}',
    });

    expect(result).toMatchObject({ class: "context_overflow", retryable: false, status: 400 });
  });

  it("formats one concise retry exhaustion cause", () => {
    const text = formatProviderError(
      {
        class: "overloaded",
        provider: "anthropic",
        model: "claude-fable-5-2",
        detail: "Overloaded",
      },
      { retries: 4, elapsedMs: 31_000 },
    );

    expect(text).toBe("overloaded (anthropic/claude-fable-5-2): overloaded — 4 retries over 31s");
  });

  it("does not retry authentication or certificate failures", () => {
    expect(resolveProviderError({ provider: "anthropic", status: 401 }).retryable).toBe(false);
    const certificateError = Object.assign(new Error("certificate has expired"), {
      code: "CERT_HAS_EXPIRED",
    });
    expect(resolveProviderError({ provider: "xai", error: certificateError })).toMatchObject({
      class: "network",
      retryable: false,
    });
  });

  it("classifies a silent stream as retryable network, never unknown", () => {
    const result = resolveProviderError({
      provider: "codex",
      model: "gpt-6.1-terra",
      error: new StreamSilenceError(300_000),
    });

    expect(result).toMatchObject({
      class: "network",
      retryable: true,
      provider: "codex",
      model: "gpt-6.1-terra",
    });
  });

  it("names a content-silent stream as a network failure, never unknown", () => {
    const result = resolveProviderError({
      provider: "antigravity",
      model: "gemini-4-carbon",
      error: new StreamSilenceError(180_000, "content"),
    });

    expect(result).toMatchObject({ class: "network", failure: "transient" });
  });

  it("classifies a wrapped silent stream through the error cause chain", () => {
    const wrapped = new Error("stream attempt failed", {
      cause: new StreamSilenceError(35_000),
    });

    expect(resolveProviderError({ provider: "codex", error: wrapped })).toMatchObject({
      class: "network",
      retryable: true,
    });
  });
});

describe("provider code tables", () => {
  // Documented Z.AI envelope with a deliberately thin message. The local contract is that
  // business codes remain authoritative when intermediaries omit the descriptive text.
  it.each([
    ["1302", "rate_limit"],
    ["1303", "rate_limit"],
    ["1305", "overloaded"],
    ["1312", "rate_limit"],
  ] as const)("keeps Z.AI business code %s retryable", (code, errorClass) => {
    expect(
      resolveProviderError({
        provider: "zai",
        status: 429,
        body: JSON.stringify({ error: { code, message: "Request rejected" } }),
      }),
    ).toMatchObject({ class: errorClass, retryable: true });
  });

  it.each([
    "1113",
    "1304",
    "1308",
    "1309",
    "1310",
    "1311",
    "1313",
    "1314",
    "1315",
    "1316",
    "1317",
    "1318",
    "1319",
    "1320",
    "1321",
  ])("makes Z.AI terminal business code %s quota exhaustion", (code) => {
    expect(
      resolveProviderError({
        provider: "zai",
        status: 429,
        body: JSON.stringify({ error: { code, message: "Request rejected" } }),
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
  });

  // Documented base_resp codes. The 1008 + HTTP 429 combination is a local contract because
  // MiniMax does not publish HTTP associations for the native status table.
  it.each([
    [1000, "server", true],
    [1001, "server", true],
    [1002, "rate_limit", true],
    [1008, "quota_exhausted", false],
    [1024, "server", true],
    [1026, "invalid_request", false],
    [1027, "invalid_request", false],
    [1028, "quota_exhausted", false],
    [1030, "quota_exhausted", false],
    [1033, "server", true],
    [1039, "context_overflow", false],
    [1041, "rate_limit", true],
    [1045, "rate_limit", true],
    [1046, "invalid_request", false],
    [2014, "invalid_request", false],
    [2022, "invalid_request", false],
    [2045, "rate_limit", true],
    [2046, "rate_limit", true],
    [2047, "rate_limit", true],
    [2053, "quota_exhausted", false],
    [2056, "quota_exhausted", false],
    [2057, "auth", false],
    [2066, "server", true],
    [2068, "invalid_request", false],
    [2069, "invalid_request", false],
  ] as const)("maps MiniMax base_resp status %i", (statusCode, errorClass, retryable) => {
    const result = resolveProviderError({
      provider: "minimax",
      ...(statusCode === 1008 ? { status: 429 } : {}),
      body: JSON.stringify({ base_resp: { status_code: statusCode, status_msg: "" } }),
    });
    expect(result).toMatchObject({ class: errorClass, retryable });
    if (statusCode === 1026 || statusCode === 1027) {
      expect(result.detail).toContain("content filtered");
    }
  });

  it.each([
    [2022, "model_unavailable"],
    [2053, "billing"],
    [2057, "auth"],
    [2068, "model_unavailable"],
    [2069, "model_unavailable"],
  ] as const)("preserves the MiniMax failure meaning for trailing code %i", (code, failure) => {
    expect(
      resolveProviderError({
        provider: "minimax",
        status: 400,
        body: JSON.stringify({
          error: { type: "invalid_request_error", message: `Request rejected (${code})` },
        }),
      }),
    ).toMatchObject({ failure, retryable: false });
  });
});

describe("provider wire fixtures", () => {
  it.each([
    ["billing_error", "quota_exhausted", false],
    ["not_found_error", "invalid_request", false],
    ["timeout_error", "server", true],
  ] as const)("maps Anthropic %s", (type, errorClass, retryable) => {
    const message = type === "not_found_error" ? "model: fixture-model was not found" : type;
    expect(
      resolveProviderError({
        provider: "anthropic",
        body: JSON.stringify({ type: "error", error: { type, message } }),
      }),
    ).toMatchObject({ class: errorClass, retryable, detail: message });
  });

  it("uses Antigravity ErrorInfo reasons, RetryInfo duration, and the uiMessage flag", () => {
    const result = resolveProviderError({
      provider: "antigravity",
      status: 429,
      body: JSON.stringify({
        error: {
          code: 429,
          status: "RESOURCE_EXHAUSTED",
          message: "You have exhausted your capacity on this model.",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "QUOTA_EXHAUSTED",
              domain: "cloudcode-pa.googleapis.com",
              metadata: { uiMessage: "true", quotaResetTimeStamp: "2030-01-01T00:00:00Z" },
            },
            {
              "@type": "type.googleapis.com/google.rpc.RetryInfo",
              retry_delay: "500ms",
            },
          ],
        },
      }),
    });
    // The flag says to show the error's own message, and a spent quota stays
    // spent however short the suggested retry is.
    expect(result.detail).toStartWith("You have exhausted your capacity on this model.");
    expect(result).toMatchObject({
      class: "quota_exhausted",
      retryable: false,
      failure: "usage_limit",
      retryAfterMs: 500,
      quotaResetEpochMs: Date.parse("2030-01-01T00:00:00Z"),
    });
    expect(
      resolveProviderError({
        provider: "antigravity",
        body: '{"error":{"status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"1.5m"}]}}',
      }).retryAfterMs,
    ).toBe(90_000);
  });

  it("reads the error of a Claude model that Antigravity passes through as its message", () => {
    const upstream = {
      type: "error",
      error: { type: "invalid_request_error", message: "messages.3: fixture rejection" },
      request_id: "req_fixture",
    };
    const resolved = resolveProviderError({
      provider: "antigravity",
      status: 400,
      body: JSON.stringify({
        error: { code: 400, status: "INVALID_ARGUMENT", message: JSON.stringify(upstream) },
      }),
    });
    expect(resolved).toMatchObject({
      class: "invalid_request",
      retryable: false,
      detail: "messages.3: fixture rejection",
    });
  });

  it.each([
    ["MODEL_CAPACITY_EXHAUSTED", "overloaded"],
    ["PREFILL_QUEUE_OVERLOADED", "overloaded"],
    ["VALIDATION_REQUIRED", "auth"],
  ] as const)("maps Antigravity reason %s", (reason, errorClass) => {
    expect(
      resolveProviderError({
        provider: "antigravity",
        body: JSON.stringify({
          error: {
            message: reason === "VALIDATION_REQUIRED" ? "Verify this account" : "High traffic",
            details: [{ reason }],
          },
        }),
      }),
    ).toMatchObject({ class: errorClass, retryable: errorClass === "overloaded" });
  });

  it("keeps the whole verification page when the account check itself refused", () => {
    const verifyAt = `https://accounts.google.com/signin/continue?plt=${"y".repeat(400)}`;
    const resolved = resolveProviderError({
      provider: "antigravity",
      error: new AccountVerificationError({
        provider: "antigravity",
        reason: "Verify your account to continue.",
        verificationUrl: verifyAt,
      }),
    });
    expect(resolved).toMatchObject({ class: "auth", retryable: false });
    expect(resolved.detail).toBe(`Verify your account to continue. — verify at ${verifyAt}`);
  });

  it("carries the page that verifies an Antigravity account into the message", () => {
    const verifyAt = `https://accounts.google.com/signin/continue?sarp=1&plt=${"x".repeat(320)}`;
    const resolved = resolveProviderError({
      provider: "antigravity",
      status: 403,
      body: JSON.stringify({
        error: {
          code: 403,
          message: "Verify your account to continue.",
          status: "PERMISSION_DENIED",
          details: [
            {
              "@type": "type.googleapis.com/google.rpc.ErrorInfo",
              reason: "VALIDATION_REQUIRED",
              domain: "cloudcode-pa.googleapis.com",
              metadata: {
                validation_url: verifyAt,
                validation_error_message: "Verify your account to continue.",
                validation_url_link_text: "Verify your account",
              },
            },
            {
              "@type": "type.googleapis.com/google.rpc.Help",
              links: [{ description: "Verify your account", url: verifyAt }],
            },
          ],
        },
      }),
    });
    expect(resolved).toMatchObject({ class: "auth", retryable: false });
    expect(resolved.detail).toBe(`Verify your account to continue. — verify at ${verifyAt}`);
  });

  it("maps bare Antigravity UNAVAILABLE and preemption text as retryable", () => {
    expect(
      resolveProviderError({
        provider: "antigravity",
        body: '{"error":{"status":"UNAVAILABLE","message":"Unavailable"}}',
      }),
    ).toMatchObject({ class: "server", retryable: true });
    expect(
      resolveProviderError({
        provider: "antigravity",
        body: '{"error":{"message":"Request was preempted during decode"}}',
      }),
    ).toMatchObject({ class: "overloaded", retryable: true });
  });

  describe("Codex model at capacity", () => {
    const body = JSON.stringify({
      error: { code: "server_is_overloaded", message: "Capacity unavailable" },
    });

    it("retries without a server-named wait", () => {
      expect(resolveProviderError({ provider: "codex", status: 503, body })).toMatchObject({
        class: "overloaded",
        retryable: true,
        failure: "transient",
        retrySchedule: { maxAttempts: 4 },
      });
    });

    it("bounds the retries to four attempts spread over about a minute", () => {
      const error = new ProviderHttpError({ provider: "codex/responses", status: 503, body });
      const decisions = [1, 2, 3].map((attempt) =>
        classifyProviderError(error, { attempt, provider: "codex", model: "fixture-model" }),
      );
      expect(decisions.map((decision) => decision.kind)).toEqual(["retry", "retry", "retry"]);
      expect(
        decisions.map((decision) => (decision.kind === "retry" ? decision.maxAttempts : 0)),
      ).toEqual([4, 4, 4]);
      const totalDelayMs = decisions.reduce(
        (sum, decision) => sum + (decision.kind === "retry" ? decision.delayMs : 0),
        0,
      );
      expect(totalDelayMs).toBeGreaterThanOrEqual(50_000);
      expect(totalDelayMs).toBeLessThanOrEqual(75_000);
    });

    it("honors a wait the server names", () => {
      const error = new ProviderHttpError({
        provider: "codex/responses",
        status: 503,
        body,
        headers: { "retry-after": "45" },
      });
      expect(
        classifyProviderError(error, { attempt: 1, provider: "codex", model: "fixture-model" }),
      ).toMatchObject({ kind: "retry", delayMs: 45_000, maxAttempts: 4 });
    });
  });

  it("retries a Codex slow_down as a throttle", () => {
    expect(
      resolveProviderError({
        provider: "codex",
        status: 503,
        body: JSON.stringify({ error: { code: "slow_down", message: "Slow down" } }),
      }),
    ).toMatchObject({ class: "rate_limit", retryable: true, failure: "rate_limited" });
  });

  it.each([
    ["Try again in 2 s", 2_000],
    ["Try again in 750ms", 750],
  ] as const)("parses Codex message delay from %s", (message, retryAfterMs) => {
    expect(
      resolveProviderError({
        provider: "codex",
        body: JSON.stringify({ error: { type: "rate_limit_exceeded", message } }),
      }),
    ).toMatchObject({ class: "rate_limit", retryable: true, retryAfterMs });
  });

  it("maps Codex cyber_policy and usage metadata", () => {
    expect(
      resolveProviderError({
        provider: "codex",
        body: '{"type":"response.failed","response":{"error":{"code":"cyber_policy","message":"Request blocked"}}}',
      }),
    ).toMatchObject({ class: "invalid_request", retryable: false });

    const result = resolveProviderError({
      provider: "codex",
      status: 429,
      headers: {
        "x-codex-active-limit": "primary",
        "x-codex-rate-limit-reached-type": "weekly",
        "x-codex-promo-message": "Upgrade for more usage",
      },
      body: '{"error":{"type":"usage_limit_reached","message":"Usage limit reached","resets_at":1893456000}}',
    });
    expect(result).toMatchObject({ class: "quota_exhausted", retryable: false });
    expect(result.quotaResetEpochMs).toBe(1_893_456_000_000);
    expect(result.detail).toContain("active limit: primary");
    expect(result.detail).toContain("limit type: weekly");
    expect(result.detail).toContain("Upgrade for more usage");
    expect(result.detail).not.toContain("T00:00:00.000Z");
    expect(result.detail).toMatch(/— resets \w{3} \d{1,2}, 20\d\d at \d{1,2}(:\d{2})?(am|pm) \(/);
  });

  it("renders near-future resets as short local times instead of ISO stamps", () => {
    const resetsAtSeconds = Math.floor((Date.now() + 2 * 3_600_000) / 1000);
    const result = resolveProviderError({
      provider: "codex",
      status: 429,
      body: `{"error":{"type":"usage_limit_reached","message":"Usage limit reached","resets_at":${resetsAtSeconds}}}`,
    });
    expect(result.detail).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    expect(result.detail).toMatch(/— resets \d{1,2}(:\d{2})?(am|pm) \(/);
  });

  // Documented OpenAI-style envelopes; the coding endpoint's accepted envelope is a local contract.
  it("keeps Kimi quota terminal and token-sized invalid requests out of auth", () => {
    expect(
      resolveProviderError({
        provider: "kimi",
        status: 429,
        body: '{"error":{"type":"exceeded_current_quota_error","message":"Current quota exceeded"}}',
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
    expect(
      resolveProviderError({
        provider: "kimi",
        status: 400,
        body: '{"error":{"type":"invalid_request_error","message":"Input token length too long"}}',
      }),
    ).toMatchObject({ class: "context_overflow", retryable: false });
    expect(
      resolveProviderError({
        provider: "kimi",
        status: 400,
        body: '{"error":{"type":"invalid_request_error","message":"prompt tokens + max_tokens exceeds context limit"}}',
      }),
    ).toMatchObject({ class: "context_overflow", retryable: false });
  });

  it("maps DeepSeek balance and overload statuses", () => {
    expect(
      resolveProviderError({
        provider: "deepseek",
        status: 402,
        body: '{"error":{"message":"Insufficient Balance","type":"unknown_error"}}',
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
    expect(
      resolveProviderError({
        provider: "deepseek",
        body: '{"error":{"message":"Insufficient Balance","type":"unknown_error"}}',
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
    expect(resolveProviderError({ provider: "deepseek", status: 503 })).toMatchObject({
      class: "overloaded",
      retryable: true,
    });
  });

  it("maps xAI credit, free-usage, and policy denials from inference responses", () => {
    expect(
      resolveProviderError({
        provider: "xai",
        status: 402,
        body: '{"error":{"message":"Payment required"}}',
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
    expect(
      resolveProviderError({
        provider: "xai",
        status: 403,
        body: '{"error":{"message":"You have run out of credits"}}',
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
    expect(
      resolveProviderError({
        provider: "xai",
        status: 429,
        body: JSON.stringify({
          error: {
            code: "subscription:free-usage-exhausted",
            message: "Free usage exhausted",
          },
        }),
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });

    expect(
      resolveProviderError({
        provider: "xai",
        status: 403,
        body: '{"error":{"message":"Content violates usage guidelines."}}',
      }),
    ).toMatchObject({ class: "invalid_request", retryable: false });
  });

  it("keeps xAI policy terminal and status-less service errors retryable", () => {
    expect(
      resolveProviderError({
        provider: "xai",
        status: 403,
        body: '{"error":{"message":"Content violates usage guidelines."}}',
      }),
    ).toMatchObject({
      class: "invalid_request",
      retryable: false,
      failure: "rejected",
      detail: "content filtered: Content violates usage guidelines.",
    });
    expect(
      resolveProviderError({
        provider: "xai",
        body: '{"code":"The service is currently unavailable","error":"Service temporarily unavailable."}',
      }),
    ).toMatchObject({ class: "server", retryable: true });
  });

  // Documented Responses event shapes; this test states the local status-less retry contract.
  it.each([
    [
      "response.failed",
      {
        type: "response.failed",
        response: { error: { code: "service_unavailable", message: "Model failed" } },
      },
    ],
    [
      "response.error",
      {
        type: "response.error",
        error: { code: "service_unavailable", message: "Model failed" },
      },
    ],
  ] as const)("retries xAI %s events", (_type, event) => {
    expect(resolveProviderError({ provider: "xai", body: JSON.stringify(event) })).toMatchObject({
      class: "server",
      retryable: true,
    });
  });

  it("maps xAI prompt and weekly-limit language", () => {
    expect(
      resolveProviderError({
        provider: "xai",
        body: '{"error":{"message":"This model maximum prompt length is 256000"}}',
      }),
    ).toMatchObject({ class: "context_overflow", retryable: false });
    expect(
      resolveProviderError({
        provider: "xai",
        status: 429,
        body: "You hit your weekly limit. Upgrade to a higher tier for more usage",
      }),
    ).toMatchObject({ class: "quota_exhausted", retryable: false });
  });

  it("carries Codex usage headers through ProviderHttpError", () => {
    const decision = classifyProviderError(
      new ProviderHttpError({
        provider: "codex",
        status: 429,
        body: '{"error":{"type":"usage_limit_reached","message":"Usage limit reached"}}',
        headers: {
          "x-codex-active-limit": "secondary",
          "x-codex-rate-limit-reached-type": "weekly",
        },
      }),
      { provider: "codex" },
    );
    expect(decision).toMatchObject({ kind: "fail", reason: "quota_exhausted" });
    if (decision.kind === "fail") {
      expect(decision.userMessage).toContain("active limit: secondary");
      expect(decision.userMessage).toContain("limit type: weekly");
    }
  });
});

describe("retry timing", () => {
  it("uses Retry-After as a floor beneath computed backoff", () => {
    const delay = getRetryDelay(2, 100, 32_000, 500);
    expect(delay).toBeGreaterThanOrEqual(1_000);
    expect(delay).toBeLessThanOrEqual(1_250);
  });

  it("keeps fractional seconds and HTTP-date Retry-After parsing", () => {
    expect(parseRetryAfterHeader("1.5")).toBe(1_500);
    const delay = parseRetryAfterHeader(new Date(Date.now() + 5_000).toUTCString());
    expect(delay).toBeGreaterThanOrEqual(4_000);
    expect(delay).toBeLessThanOrEqual(5_000);
  });
});
