import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import "@/engine/providers/bootstrap.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { config } from "@/engine/providers/codex/config.ts";
import { platformRequestBody } from "@/engine/providers/codex/platform/transport.ts";
import { translateRequestCodex } from "@/engine/providers/codex/translate.ts";
import { stream } from "@/engine/providers/codex/transport/index.ts";
import { clearSessionState } from "@/engine/providers/codex/transport/state.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const SESSION = "00000000-0000-4000-8000-00000000f000";
const KEY = "sk-test-fixture-key-4c1e";
const FEDRAMP_KEY = "sk-proj-fedramp-test-fixture-key";

interface SentRequest {
  url: string;
  method: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const originalFetch = globalThis.fetch;
const sent: SentRequest[] = [];
let root: string;
let previousConfig: string | undefined;

const COMPLETED = [
  'data: {"type":"response.created","response":{"id":"resp_1"}}',
  "",
  'data: {"type":"response.completed","response":{"id":"resp_1","usage":{"input_tokens":10,"output_tokens":2}}}',
  "",
  "",
].join("\n");

function fakePlatform(respond: () => Response): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : {},
    });
    return respond();
  }) as typeof fetch;
}

function context(): RequestContext {
  return {
    provider: "codex",
    model: "gpt-6.2-astra",
    effort: "low",
    permissionMode: "default",
    sessionId: SESSION,
    cwd: root,
    turnId: "turn-fixture",
    agentic: true,
  } as RequestContext;
}

const MESSAGES: Message[] = [
  { role: "system", content: [{ type: "text", text: "fixed-system-instruction" }] },
  { role: "user", content: [{ type: "text", text: "explain the build" }] },
];

const TOOLS: unknown[] = [
  {
    name: "Bash",
    description: "Run a shell command.",
    input_schema: { type: "object", properties: { command: { type: "string" } } },
  },
  {
    name: "WebSearch",
    description: "Search the web.",
    input_schema: { type: "object", properties: { query: { type: "string" } } },
  },
];

async function turn(body: unknown): Promise<string> {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream(context(), body, new AbortController().signal)) {
    text += decoder.decode(chunk);
  }
  return text;
}

async function storeKey(apiKey: string): Promise<void> {
  await saveFor("codex", { apiKey, models: ["gpt-6.2-astra"], installationId: "install-fixture" });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "codex-platform-transport-"));
  previousConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = root;
  sent.length = 0;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  clearSessionState(SESSION);
  if (previousConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = previousConfig;
  removeScratch(root);
});

describe("Codex API key lane on the wire", () => {
  it("posts the turn to the public Responses API over HTTP with only the key, content type, accept and an otherside User-Agent", async () => {
    await storeKey(KEY);
    fakePlatform(
      () => new Response(COMPLETED, { headers: { "content-type": "text/event-stream" } }),
    );
    const body = translateRequestCodex(context(), MESSAGES, TOOLS);
    expect(await turn(body)).toContain("response.completed");
    expect(sent).toHaveLength(1);
    const [request] = sent;
    expect(request?.url).toBe("https://api.openai.com/v1/responses");
    expect(request?.method).toBe("POST");
    expect([...(request?.headers.keys() ?? [])].sort()).toEqual([
      "accept",
      "authorization",
      "content-type",
      "user-agent",
    ]);
    expect(request?.headers.get("authorization")).toBe(`Bearer ${KEY}`);
    expect(request?.headers.get("accept")).toBe("text/event-stream");
    expect(request?.headers.get("content-type")).toBe("application/json");
    expect(request?.headers.get("user-agent")).toMatch(/^otherside-cli\/\d+\.\d+\.\d+ \(/);
  });

  it("sends a public Responses body: full input, instructions and tools at the top, no Codex extensions", async () => {
    await storeKey(KEY);
    fakePlatform(() => new Response(COMPLETED));
    await turn(translateRequestCodex(context(), MESSAGES, TOOLS));
    const body = sent[0]?.body ?? {};
    expect(Object.keys(body)).toEqual([
      "model",
      "instructions",
      "input",
      "tools",
      "tool_choice",
      "parallel_tool_calls",
      "reasoning",
      "store",
      "stream",
      "include",
      "prompt_cache_key",
      "text",
    ]);
    expect(body).toMatchObject({
      model: "gpt-6.2-astra",
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: SESSION,
      reasoning: { effort: "low", summary: "auto" },
      text: { verbosity: "low" },
    });
    expect(body.reasoning).not.toHaveProperty("context");
    const tools = body.tools as { type: string; name?: string }[];
    expect(tools.map((tool) => tool.name ?? tool.type)).toEqual(["Bash", "WebSearch"]);
    expect(tools.every((tool) => tool.type === "function")).toBe(true);
    const input = body.input as { type: string; id?: string }[];
    expect(input.map((item) => item.type)).toEqual(["message"]);
    expect(input.every((item) => item.id === undefined)).toBe(true);
  });

  it("drops what the public API does not take from a Codex body", () => {
    expect(
      platformRequestBody({
        model: "gpt-6.2-astra",
        input: [],
        reasoning: null,
        previous_response_id: "resp_0",
        client_metadata: { session_id: SESSION },
        stream: false,
      }),
    ).toEqual({ model: "gpt-6.2-astra", input: [], stream: true });
  });

  it("marks a FedRAMP key's requests", async () => {
    await storeKey(FEDRAMP_KEY);
    fakePlatform(() => new Response(COMPLETED));
    await turn(translateRequestCodex(context(), MESSAGES, TOOLS));
    expect(sent[0]?.headers.get("x-openai-fedramp")).toBe("true");
  });

  it("fails a refused key as an authentication failure without trying to renew it", async () => {
    await storeKey(KEY);
    fakePlatform(() =>
      Response.json(
        { error: { code: "invalid_api_key", type: "invalid_request_error", message: "Bad key" } },
        { status: 401 },
      ),
    );
    const failure = await turn({ model: "gpt-6.2-astra", input: [] }).catch((error) => error);
    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect((failure as ProviderHttpError).status).toBe(401);
    expect(sent.map((request) => request.url)).toEqual(["https://api.openai.com/v1/responses"]);
    expect(config.recoverableError?.(failure, context(), 1)).toMatchObject({
      kind: "fail",
      failure: "auth",
    });
  });
});
