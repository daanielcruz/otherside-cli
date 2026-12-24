import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProviderRequest, RetryDecision } from "@/engine/contract/types.ts";
import { availableModelsForProvider } from "@/engine/model/catalog.ts";
import { forgetDeniedModels } from "@/engine/providers/anthropic/bedrock/model-access.ts";
import {
  bedrockStream,
  translateResponseBedrock,
} from "@/engine/providers/anthropic/bedrock/transport.ts";
import { config } from "@/engine/providers/anthropic/config.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type { TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  type BedrockCredential,
  loadFor,
  saveAnthropicSignIn,
} from "@/kernel/storage/credentials.ts";
import { chunked, chunkFrame, exceptionFrame, replyEvents } from "./event-stream-fixture.ts";

const ENVIRONMENT_KEYS = [
  "OTHERSIDE_CONFIG_DIR",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
] as const;
const FIXTURE_KEY = "fixture-bedrock-api-key-0000";
const originalFetch = globalThis.fetch;

function context(): RequestContext {
  return {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "sess-fixture",
    cwd: "/tmp/fixture",
    agentic: true,
  } as RequestContext;
}

async function collect(events: AsyncIterable<TranslatedEvent>): Promise<TranslatedEvent[]> {
  const out: TranslatedEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

function reply(bytes: Uint8Array, chunkSize: number): AsyncIterable<TranslatedEvent> {
  const request: ProviderRequest = { ctx: context(), body: {} };
  return translateResponseBedrock(
    chunked(bytes, () => chunkSize),
    request,
  );
}

function signInWith(credential: BedrockCredential): Promise<void> {
  return saveAnthropicSignIn({ lane: "bedrock", credential });
}

const replyBytes = Buffer.concat(replyEvents("hello from bedrock").map(chunkFrame));

beforeAll(() => {
  registerAllProviders();
});

describe("Bedrock reply", () => {
  it("turns chunk frames into the reply text whatever the network chunking", async () => {
    for (const size of [1, 7, replyBytes.length]) {
      const events = await collect(reply(replyBytes, size));
      const text = events
        .flatMap((event) => (event.kind === "text_delta" ? [event.text] : []))
        .join("");
      expect(text).toBe("hello from bedrock");
      expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
    }
  });

  it("raises an exception frame mid-stream as the HTTP failure it stands for", async () => {
    const bytes = Buffer.concat([
      ...replyEvents("partial").slice(0, 2).map(chunkFrame),
      exceptionFrame("throttlingException", "Too many tokens, please wait before trying again."),
    ]);
    const failure = await collect(reply(bytes, 13)).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      status: 429,
      body: JSON.stringify({
        type: "ThrottlingException",
        message: "Too many tokens, please wait before trying again.",
      }),
    });
    const decision = config.recoverableError?.(failure, context(), 1);
    expect(decision?.kind).toBe("retry");
  });
});

describe("Bedrock HTTP failures", () => {
  let root: string;
  let saved: Array<string | undefined>;
  let lastRequest: { url: string; init: RequestInit } | undefined;

  function answer(status: number, errorType: string, body: unknown): void {
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      lastRequest = { url: String(url), init: init ?? {} };
      return new Response(JSON.stringify(body), {
        status,
        headers: {
          "content-type": "application/json",
          "x-amzn-errortype": `${errorType}:http://internal.amazon.com/coral/com.amazon.bedrock/`,
        },
      });
    }) as typeof fetch;
  }

  async function failureOf(): Promise<unknown> {
    const stream = bedrockStream(
      context(),
      { model: "claude-opus-5-5", messages: [] },
      new AbortController().signal,
    );
    try {
      for await (const _chunk of stream) {
      }
    } catch (error) {
      return error;
    }
    return undefined;
  }

  function decide(error: unknown): RetryDecision | undefined {
    return config.recoverableError?.(error, context(), 1);
  }

  beforeEach(async () => {
    saved = ENVIRONMENT_KEYS.map((key) => process.env[key]);
    for (const key of ENVIRONMENT_KEYS) delete process.env[key];
    root = mkdtempSync(join(tmpdir(), "otherside-bedrock-"));
    process.env.OTHERSIDE_CONFIG_DIR = root;
    process.env.ANTHROPIC_BEDROCK_BASE_URL = "http://127.0.0.1:9";
    await signInWith({ apiKey: FIXTURE_KEY, region: "eu-west-1" });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    forgetDeniedModels();
    ENVIRONMENT_KEYS.forEach((key, index) => {
      const value = saved[index];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    removeScratch(root);
  });

  it("posts the region's profile path with the key as a bearer token", async () => {
    answer(200, "", {});
    await failureOf();
    expect(lastRequest?.url).toBe(
      "http://127.0.0.1:9/model/eu.anthropic.claude-opus-5-5/invoke-with-response-stream",
    );
    const headers = lastRequest?.init.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${FIXTURE_KEY}`);
    const sent = JSON.parse(String(lastRequest?.init.body));
    expect(sent.model).toBeUndefined();
    expect(sent.anthropic_version).toBe("bedrock-2023-05-31");
  });

  it("tells the user to pick another model when the identity may not use this one", async () => {
    answer(403, "AccessDeniedException", {
      Message: `User: arn:aws:sts::000000000000:assumed-role/FixtureRole/fixture is not authorized to perform: bedrock:InvokeModelWithResponseStream (${FIXTURE_KEY})`,
    });
    const decision = decide(await failureOf());
    expect(decision?.kind).toBe("fail");
    if (decision?.kind !== "fail") return;
    expect(decision.failure).toBe("model_unavailable");
    expect(decision.userMessage).toContain(
      "Your AWS identity is not allowed to use claude-opus-5-5 on Amazon Bedrock in eu-west-1.",
    );
    expect(decision.userMessage).toContain("is not authorized to perform");
    expect(decision.userMessage).not.toContain(FIXTURE_KEY);
  });

  it("tells the user the region does not serve the model when the profile is refused", async () => {
    answer(400, "ValidationException", {
      message:
        "Invocation of model ID anthropic.claude-opus-5-5 with on-demand throughput isn't supported.",
    });
    const decision = decide(await failureOf());
    expect(decision?.kind).toBe("fail");
    if (decision?.kind !== "fail") return;
    expect(decision.failure).toBe("model_unavailable");
    expect(decision.userMessage).toContain(
      "Amazon Bedrock does not serve claude-opus-5-5 through eu.anthropic.claude-opus-5-5 in eu-west-1.",
    );
  });

  it("fails a malformed request without retrying and shows the service's message", async () => {
    answer(400, "ValidationException", { message: "max_tokens: 200000 > 128000" });
    const decision = decide(await failureOf());
    expect(decision?.kind).toBe("fail");
    if (decision?.kind !== "fail") return;
    expect(decision.userMessage).toContain("max_tokens: 200000 > 128000");
  });

  it("retries a throttled request", async () => {
    answer(429, "ThrottlingException", { message: "Too many requests, please wait." });
    expect(decide(await failureOf())?.kind).toBe("retry");
  });

  it("classifies a rejected credential as an authentication failure", async () => {
    answer(403, "UnrecognizedClientException", {
      message: "The security token included in the request is invalid.",
    });
    const decision = decide(await failureOf());
    expect(decision?.kind).toBe("fail");
    if (decision?.kind === "fail") expect(decision.failure).toBe("auth");
  });

  it("signs an access-key request last, over every header it sends", async () => {
    await signInWith({
      accessKeyId: "AKIAFIXTUREFIXTURE00",
      secretAccessKey: "fixturesecretfixturesecretfixturesecret00",
      sessionToken: "fixture-session-token",
      region: "us-west-2",
    });
    answer(200, "", {});
    await failureOf();
    const headers = lastRequest?.init.headers as Record<string, string>;
    const sent = String(lastRequest?.init.body);
    expect(headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIAFIXTUREFIXTURE00\/\d{8}\/us-west-2\/bedrock\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/,
    );
    const signed = headers.authorization?.match(/SignedHeaders=([^,]+)/)?.[1]?.split(";") ?? [];
    const unsigned = new Set(["authorization", "user-agent", "connection"]);
    const sentNames = Object.keys(headers).map((name) => name.toLowerCase());
    expect(signed).toEqual([...sentNames.filter((name) => !unsigned.has(name)), "host"].sort());
    expect(signed).toContain("x-amz-security-token");
    expect(headers["x-amz-content-sha256"]).toBe(
      new Bun.CryptoHasher("sha256").update(sent).digest("hex"),
    );
    expect(lastRequest?.url).toContain("/model/us.anthropic.claude-opus-5-5/");
  });

  it("says expired pasted credentials must be renewed, without retrying or signing out", async () => {
    await signInWith({
      accessKeyId: "AKIAFIXTUREFIXTURE00",
      secretAccessKey: "fixturesecretfixturesecretfixturesecret00",
      sessionToken: "fixture-session-token",
      region: "us-east-1",
    });
    answer(403, "ExpiredTokenException", {
      message: "The security token included in the request is expired",
    });
    const decision = decide(await failureOf());
    expect(decision?.kind).toBe("fail");
    if (decision?.kind !== "fail") return;
    expect(decision.failure).toBe("auth");
    expect(decision.userMessage).toContain("These AWS credentials have expired.");
    expect(await loadFor("anthropicBedrock")).not.toBeNull();
  });

  it("stops offering a model the identity was refused, for that credential only", async () => {
    answer(403, "AccessDeniedException", {
      Message: "not authorized to perform: bedrock:InvokeModel",
    });
    await failureOf();
    expect(config.modelAvailable?.("claude-opus-5-5", context())).toBe(false);
    expect(config.modelAvailable?.("claude-opus-5-5[1m]", context())).toBe(false);
    expect(config.modelAvailable?.("claude-sonnet-5-5", context())).toBe(true);
    expect(availableModelsForProvider("anthropic").map((model) => model.id)).not.toContain(
      "claude-opus-5-5",
    );
    await signInWith({ apiKey: "fixture-other-bedrock-key", region: "eu-west-1" });
    expect(config.modelAvailable?.("claude-opus-5-5", context())).toBe(true);
  });
});
