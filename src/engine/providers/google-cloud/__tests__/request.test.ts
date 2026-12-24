import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { studioWireBody } from "../ai-studio.ts";
import { config } from "../config.ts";
import { CLOUD_PROVIDER, findRoute, listGoogleCloudModels } from "../routes.ts";
import { translateRequest } from "../translate.ts";

const PROJECT = "sample-project";
const ACCOUNT = "fixture@example.org";
const ACCESS_TOKEN = "test-access-token";
const GEMINI_KEY = "test-gemini-key";
const DEPLETED_BODY = JSON.stringify({
  error: {
    code: 402,
    message:
      "Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects to manage your project and billing.",
    status: "RESOURCE_EXHAUSTED",
  },
});
const HISTORY: Message[] = [{ role: "user", content: [{ type: "text", text: "hello" }] }];

interface SentRequest {
  url: string;
  init: RequestInit;
  headers: [string, string][];
}

const originalFetch = globalThis.fetch;
const originalPath = process.env.PATH;
const originalConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
const sent: SentRequest[] = [];
let root: string;

function ctxFor(model: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: CLOUD_PROVIDER,
    model,
    effort: null,
    cwd: ".",
    sessionId: "test-session",
    permissionMode: "default",
    ...overrides,
  };
}

function fakeFetch(reply: () => Response = () => new Response("data: {}\n\n")): void {
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    sent.push({
      url: String(input),
      init: init ?? {},
      headers: Object.entries((init?.headers ?? {}) as Record<string, string>),
    });
    return reply();
  }) as typeof fetch;
}

async function sendRequest(ctx: RequestContext): Promise<SentRequest> {
  const body = translateRequest(ctx, HISTORY, []);
  for await (const _chunk of config.stream?.(ctx, body, new AbortController().signal) ?? []) {
    // the stream is only read to completion
  }
  const request = sent[0];
  if (!request) throw new Error("no request was sent");
  return request;
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "google-cloud-request-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
  const bin = join(root, "bin");
  const windows = process.platform === "win32";
  const gcloud = join(bin, windows ? "gcloud.cmd" : "gcloud");
  mkdirSync(bin);
  writeFileSync(gcloud, `${windows ? "@" : "#!/bin/sh\n"}echo ${ACCESS_TOKEN}\n`);
  chmodSync(gcloud, 0o755);
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  sent.length = 0;
  fakeFetch();
  await saveFor(CLOUD_PROVIDER, { project: PROJECT, account: ACCOUNT });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  process.env.PATH = originalPath;
  if (originalConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = originalConfigDir;
  removeScratch(root);
});

describe("Google Cloud project request", () => {
  test("posts a Gemini turn to the project's Vertex endpoint with the gcloud token", async () => {
    const ctx = ctxFor("gemini-4-neon");
    const request = await sendRequest(ctx);
    expect(request.url).toBe(
      `https://aiplatform.googleapis.com/v1/projects/${PROJECT}/locations/global/publishers/google/models/gemini-4-neon:streamGenerateContent?alt=sse`,
    );
    expect(request.init.method).toBe("POST");
    expect(request.init.redirect).toBe("error");
    expect(request.headers).toEqual([
      ["Authorization", `Bearer ${ACCESS_TOKEN}`],
      ["X-Goog-User-Project", PROJECT],
      ["Content-Type", "application/json"],
      ["Accept", "text/event-stream"],
      ["User-Agent", othersideUserAgent()],
    ]);
    expect(request.init.body).toBe(JSON.stringify(translateRequest(ctx, HISTORY, [])));
    expect(request.init.body).toBe(
      '{"contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{"thinkingConfig":{"includeThoughts":true,"thinkingLevel":"HIGH"}}}',
    );
  });

  test("closes the connection after a stream idle timeout", async () => {
    const request = await sendRequest(ctxFor("gemini-4-neon", { freshConnection: true }));
    expect(request.init.keepalive).toBe(false);
    expect(request.headers.at(-1)).toEqual(["Connection", "close"]);
  });
});

describe("Gemini API key request", () => {
  beforeEach(async () => {
    await saveFor(CLOUD_PROVIDER, { apiKey: GEMINI_KEY });
  });

  test("posts a Gemini turn to the AI Studio endpoint with the key in a header only", async () => {
    const ctx = ctxFor("gemini-4-neon");
    const request = await sendRequest(ctx);
    expect(request.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse",
    );
    expect(request.url).not.toContain(GEMINI_KEY);
    expect(request.init.method).toBe("POST");
    expect(request.init.redirect).toBe("error");
    expect(request.headers).toEqual([
      ["x-goog-api-key", GEMINI_KEY],
      ["Content-Type", "application/json"],
      ["Accept", "text/event-stream"],
      ["User-Agent", othersideUserAgent()],
    ]);
    expect(request.init.body).toBe(
      '{"contents":[{"role":"user","parts":[{"text":"hello"}]}],"generationConfig":{"thinkingConfig":{"includeThoughts":true,"thinkingLevel":"HIGH"}}}',
    );
    expect(String(request.init.body)).not.toContain(GEMINI_KEY);
  });

  test("closes the connection after a stream idle timeout", async () => {
    const request = await sendRequest(ctxFor("gemini-4-neon", { freshConnection: true }));
    expect(request.init.keepalive).toBe(false);
    expect(request.headers.at(-1)).toEqual(["Connection", "close"]);
  });

  test("sends the highest thinking level the API accepts for an extra high effort", async () => {
    const request = await sendRequest(ctxFor("gemini-4-neon", { effort: "xhigh" }));
    expect(JSON.parse(String(request.init.body)).generationConfig.thinkingConfig).toEqual({
      includeThoughts: true,
      thinkingLevel: "HIGH",
    });
  });

  test("leaves the thinking level off a model that takes a thinking budget", () => {
    const body = {
      contents: [],
      generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "MEDIUM" } },
    };
    expect(studioWireBody("gemini-2.5-flash", body)).toEqual({
      contents: [],
      generationConfig: { thinkingConfig: { includeThoughts: true } },
    });
    expect(studioWireBody("gemini-3.5-flash", body)).toEqual(body);
  });

  test("offers Gemini models only, never a publisher route of another vendor", () => {
    expect(listGoogleCloudModels().map((model) => model.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash",
    ]);
    expect(findRoute("claude-opus-5-5")).toBeUndefined();
    expect(config.modelAvailable?.("muse-wonder-1.0", null)).toBe(false);
    expect(() => translateRequest(ctxFor("claude-opus-5-5"), HISTORY, [])).toThrow(
      "Unknown Google Cloud model",
    );
  });

  test("reports the depleted prepayment credits as a quota error that is not retried", async () => {
    fakeFetch(() => new Response(DEPLETED_BODY, { status: 402 }));
    const ctx = ctxFor("gemini-4-neon");
    const failure = await sendRequest(ctx).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect((failure as ProviderHttpError).status).toBe(402);
    expect((failure as ProviderHttpError).quotaExhausted).toBe(true);
    const decision = config.recoverableError?.(failure, ctx, 1);
    expect(decision).toMatchObject({
      kind: "fail",
      failure: "billing",
      quotaExhausted: true,
      status: 402,
    });
    expect(decision?.kind === "fail" ? decision.userMessage : "").toContain(
      "Your prepayment credits are depleted. Please go to AI Studio",
    );
    expect(sent).toHaveLength(1);
  });
});
