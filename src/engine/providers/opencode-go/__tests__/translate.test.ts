import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  beginPromptCacheAttempt,
  finishPromptCacheAttempt,
  type PromptCacheDiagnosticRecord,
  recordPromptCacheEvent,
  resetPromptCacheDiagnosticsForTests,
  setPromptCacheDiagnosticSinkForTests,
} from "@/devtools/prompt-cache.ts";
import { buildChatBody } from "@/engine/providers/opencode-go/envelope.ts";
import { stream } from "@/engine/providers/opencode-go/stream.ts";
import {
  translateResponse,
  usageFromOpenCodeGo,
} from "@/engine/providers/opencode-go/translate.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const encoder = new TextEncoder();

async function* sseChunks(lines: string[]): AsyncIterable<Uint8Array> {
  for (const line of lines) {
    yield encoder.encode(line);
  }
}

async function collectEvents(lines: string[]): Promise<ProviderEvent[]> {
  const out: ProviderEvent[] = [];
  for await (const event of translateResponse(sseChunks(lines))) {
    out.push(event);
  }
  return out;
}

describe("OpenCode Go SSE translation", () => {
  it("streams reasoning_content, text content, fragmented tool calls, and exact cache usage", async () => {
    const events = await collectEvents([
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        model: "deepseek-v4.1-flash",
        choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "Let me check " } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ index: 0, delta: { reasoning_content: "the repo." } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ index: 0, delta: { content: "Checking now." } }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_abc",
                  type: "function",
                  function: { name: "Read", arguments: '{"pa' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: 'th":"README.md"}' } }],
            },
          },
        ],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-1",
        choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
        usage: {
          prompt_tokens: 1619,
          completion_tokens: 16,
          total_tokens: 1635,
          prompt_tokens_details: { cached_tokens: 1536 },
          completion_tokens_details: { reasoning_tokens: 12 },
          cost: 0,
          opencode: {
            billing_source: "go",
            tokens: {
              input: 83,
              output: 16,
              reasoning: 12,
              cache_read: 1536,
              cache_write_5m: 0,
              cache_write_1h: 0,
            },
          },
        },
      })}\n\n`,
      "data: [DONE]\n\n",
    ]);

    expect(events).toEqual([
      { kind: "message_start", id: "chatcmpl-1" },
      { kind: "thinking_delta", text: "Let me check " },
      { kind: "thinking_delta", text: "the repo." },
      { kind: "text_delta", text: "Checking now." },
      { kind: "tool_call_start", id: "call_abc", name: "Read" },
      { kind: "tool_call_input_delta", id: "call_abc", partial: '{"pa' },
      { kind: "tool_call_input_delta", id: "call_abc", partial: 'th":"README.md"}' },
      {
        kind: "usage",
        inputTokens: 83,
        outputTokens: 16,
        thoughtTokens: 12,
        cacheReadInputTokens: 1536,
      },
      {
        kind: "tool_call_complete",
        id: "call_abc",
        name: "Read",
        input: { path: "README.md" },
      },
      { kind: "message_stop", stop_reason: "tool_calls" },
    ]);
  });

  it("subtracts cached_tokens from prompt_tokens when opencode.tokens is absent", () => {
    const usage = usageFromOpenCodeGo({
      prompt_tokens: 10_000,
      completion_tokens: 250,
      prompt_tokens_details: { cached_tokens: 8_500 },
      completion_tokens_details: { reasoning_tokens: 100 },
    });
    expect(usage).toEqual({
      kind: "usage",
      inputTokens: 1_500,
      outputTokens: 250,
      thoughtTokens: 100,
      cacheReadInputTokens: 8_500,
    });
  });

  it("captures 5m and 1h cache creation counters from opencode.tokens when present", () => {
    const usage = usageFromOpenCodeGo({
      prompt_tokens: 4_200,
      completion_tokens: 60,
      opencode: {
        billing_source: "go",
        tokens: {
          input: 200,
          output: 60,
          reasoning: 20,
          cache_read: 3_000,
          cache_write_5m: 600,
          cache_write_1h: 400,
        },
      },
    });
    expect(usage).toEqual({
      kind: "usage",
      inputTokens: 200,
      outputTokens: 60,
      thoughtTokens: 20,
      cacheCreationInputTokens: 1_000,
      cacheCreation5mInputTokens: 600,
      cacheCreation1hInputTokens: 400,
      cacheReadInputTokens: 3_000,
    });
  });

  it("reports zero cacheReadInputTokens on cold turns without prompt_tokens_details", () => {
    const usage = usageFromOpenCodeGo({ prompt_tokens: 3_000, completion_tokens: 50 });
    expect(usage).toEqual({
      kind: "usage",
      inputTokens: 3_000,
      outputTokens: 50,
      cacheReadInputTokens: 0,
    });
  });
});

describe("prompt-cache diagnostic classification on OpenCode Go", () => {
  const prevDiag = process.env.OTHERSIDE_PROMPT_CACHE_DIAG;

  beforeEach(() => {
    process.env.OTHERSIDE_PROMPT_CACHE_DIAG = "1";
    resetPromptCacheDiagnosticsForTests();
  });

  afterEach(() => {
    resetPromptCacheDiagnosticsForTests();
    if (prevDiag === undefined) delete process.env.OTHERSIDE_PROMPT_CACHE_DIAG;
    else process.env.OTHERSIDE_PROMPT_CACHE_DIAG = prevDiag;
  });

  it("classifies consecutive OpenCode Go turns with cache reuse as healthy with zero prefix changes", () => {
    const records: PromptCacheDiagnosticRecord[] = [];
    setPromptCacheDiagnosticSinkForTests((_sessionId, record) => records.push(record));

    const ctx = {
      provider: "opencode-go",
      model: "kimi-k3.1-pro",
      effort: "high",
      sessionId: "cache-diag-session",
      cwd: "/work/project",
      permissionMode: "default",
    } as unknown as RequestContext;

    const history: Message[] = [
      { role: "system", content: [{ type: "text", text: "Stable harness system prompt." }] },
      { role: "user", content: [{ type: "text", text: "Turn 1 prompt" }] },
    ];

    const runTurn = (usagePayload: Record<string, unknown>, nowMs: number): void => {
      const body = buildChatBody(ctx, history, []);
      const attempt = beginPromptCacheAttempt({ ctx, body, attempt: 1, resumed: false, nowMs });
      const usage = usageFromOpenCodeGo(usagePayload);
      if (usage) recordPromptCacheEvent(attempt, usage);
      recordPromptCacheEvent(attempt, { kind: "message_stop", stop_reason: "stop" });
      finishPromptCacheAttempt(attempt, "completed", nowMs + 200);
    };

    runTurn(
      {
        prompt_tokens: 5_000,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 0 },
      },
      1_000,
    );

    history.push(
      { role: "assistant", content: [{ type: "text", text: "Turn 1 reply" }] },
      { role: "user", content: [{ type: "text", text: "Turn 2 prompt" }] },
    );
    runTurn(
      {
        prompt_tokens: 5_200,
        completion_tokens: 45,
        prompt_tokens_details: { cached_tokens: 4_800 },
      },
      5_000,
    );

    history.push(
      { role: "assistant", content: [{ type: "text", text: "Turn 2 reply" }] },
      { role: "user", content: [{ type: "text", text: "Turn 3 prompt" }] },
    );
    runTurn(
      {
        prompt_tokens: 5_500,
        completion_tokens: 50,
        prompt_tokens_details: { cached_tokens: 5_100 },
      },
      10_000,
    );

    expect(records.map((r) => r.classification)).toEqual([
      "baseline",
      "insufficient_metrics",
      "healthy",
    ]);
    expect(records[2]?.comparison.changes).toEqual([]);
    expect(records[2]?.response.inputTokens).toBe(400);
    expect(records[2]?.response.cacheReadInputTokens).toBe(5_100);
  });
});

describe("OpenCode Go stream transport", () => {
  let tempDir: string;
  let prevConfigDir: string | undefined;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "opencode-go-stream-test-"));
    prevConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = tempDir;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    mock.restore();
    if (prevConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = prevConfigDir;
    removeScratch(tempDir);
  });

  it("retries once on HTTP 401 after refreshing rotated OAuth tokens", async () => {
    await saveFor("opencode-go", {
      accessToken: "oc_stale_access",
      refreshToken: "oc_refresh_1",
      expiresAt: Date.now() + 3_600_000,
    });

    const authHeaders: string[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/console/auth/device/token")) {
        return new Response(
          JSON.stringify({
            access_token: "oc_fresh_access",
            refresh_token: "oc_refresh_2",
            expires_in: 3600,
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization") ?? "";
      authHeaders.push(auth);
      expect(headers.get("x-opencode-session")).toBe("ses_stream-sess");
      expect(headers.get("user-agent")).toMatch(/^otherside\//);
      if (auth === "Bearer oc_stale_access") {
        return new Response("unauthorized", { status: 401 });
      }
      return new Response("data: [DONE]\n\n", {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    }) as unknown as typeof fetch;

    const ctx = {
      provider: "opencode-go",
      model: "kimi-k3.1-pro",
      effort: "high",
      sessionId: "stream-sess",
      cwd: "/work/project",
      permissionMode: "default",
    } as unknown as RequestContext;

    const body = buildChatBody(
      ctx,
      [{ role: "user", content: [{ type: "text", text: "ping" }] }],
      [],
    );
    const chunks: string[] = [];
    for await (const chunk of stream(ctx, body, new AbortController().signal)) {
      chunks.push(new TextDecoder().decode(chunk));
    }

    expect(authHeaders).toEqual(["Bearer oc_stale_access", "Bearer oc_fresh_access"]);
    expect(chunks.join("")).toContain("[DONE]");
  });
});
