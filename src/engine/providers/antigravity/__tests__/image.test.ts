import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as authModule from "@/engine/providers/antigravity/auth.ts";
import * as fingerprintModule from "@/engine/providers/antigravity/fingerprint.ts";
import * as usageModule from "@/engine/providers/antigravity/usage.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const realAuthModule = { ...authModule };
const realFingerprintModule = { ...fingerprintModule };
const realUsageModule = { ...usageModule };

mock.module("@/engine/providers/antigravity/auth.ts", () => ({
  ...realAuthModule,
  currentTokens: async () => ({
    accessToken: "google-access",
    refreshToken: "google-refresh",
    expiresAt: Date.now() + 60_000,
  }),
  resolveProjectId: async () => "project-123",
}));

mock.module("@/engine/providers/antigravity/fingerprint.ts", () => ({
  ...realFingerprintModule,
  backendHost: () => "https://daily-cloudcode-pa.googleapis.com",
  generateContentUrl: () => "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
  userAgent: () => "antigravity-test-agent",
}));

mock.module("@/engine/providers/antigravity/usage.ts", () => ({
  ...realUsageModule,
  refreshAntigravityQuotaWarning: async () => {},
}));

function writeSettings(configDir: string, settings: Partial<UserConfig>): void {
  writeFileSync(join(configDir, "settings.json"), JSON.stringify(settings));
}

import { spyOn } from "bun:test";
import { base64, solidPng } from "@/engine/providers/__tests__/image-fixtures.ts";
import {
  ImageGenerationRefusedError,
  type ImageSize,
} from "@/engine/providers/image-generation.ts";
import { GenerateImage } from "@/engine/tools/builtins/generate-image.ts";
import * as transport from "@/engine/transport/http1-socket.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { generateImage } from "../image.ts";

async function* bodyBytes(text: string): AsyncIterable<Uint8Array> {
  yield Buffer.from(text, "utf8");
}

function jsonReply(value: unknown, status = 200): transport.Http1Response {
  return {
    status,
    headers: new Map([["content-type", "application/json"]]),
    body: bodyBytes(JSON.stringify(value)),
  };
}

const CATALOG = { imageGenerationModelIds: ["imagen-model"] };
const NANO_BANANA = "gemini-nano-banana-3";
const FLASH = "gemini-3.1-flash-image";
const PNG_DATA = base64(solidPng(2, 2));

function imageReply(candidate: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return jsonReply({ response: { candidates: [candidate], ...extra } });
}

function inlineCandidate(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    content: { parts: [{ inlineData: { mimeType: "image/png", data: PNG_DATA } }] },
    ...extra,
  };
}

afterAll(() => {
  mock.module("@/engine/providers/antigravity/auth.ts", () => realAuthModule);
  mock.module("@/engine/providers/antigravity/fingerprint.ts", () => realFingerprintModule);
  mock.module("@/engine/providers/antigravity/usage.ts", () => realUsageModule);
});

interface SentRequest {
  input: transport.Http1RequestInput;
  contentLengthAt: number;
}

describe("Gemini image generation", () => {
  let sendSpy: ReturnType<typeof spyOn> | undefined;

  function replyWith(
    generation: () => transport.Http1Response,
    imageGenerationModelIds: unknown[] = CATALOG.imageGenerationModelIds,
  ): SentRequest[] {
    const calls: SentRequest[] = [];
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(
      async (input, contentLengthAt) => {
        calls.push({ input, contentLengthAt });
        return calls.length === 1 ? jsonReply({ imageGenerationModelIds }) : generation();
      },
    );
    return calls;
  }

  function envelopeOf(call: SentRequest | undefined): Record<string, unknown> {
    return JSON.parse(call?.input.payload.toString("utf8") ?? "{}");
  }

  let configDir: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  // An empty settings home keeps the envelope on the built-in defaults.
  beforeEach(() => {
    sendSpy?.mockRestore();
    configDir = mkdtempSync(join(tmpdir(), "gemini-image-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  });

  afterEach(() => {
    sendSpy?.mockRestore();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  it("sends the image_gen envelope with one candidate, the aspect ratio and no inner model", async () => {
    const calls = replyWith(() => imageReply(inlineCandidate()));

    const result = await generateImage({
      prompt: "paint a moonlit lake",
      images: [{ mediaType: "image/jpeg", data: "jpeg-ref" }],
    });

    expect(result).toMatchObject({
      base64: PNG_DATA,
      mediaType: "image/png",
      model: "imagen-model",
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]?.input.url.toString()).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels",
    );
    expect(calls[0]?.contentLengthAt).toBe(1);
    expect(calls[0]?.input.headerLines).toEqual([
      "User-Agent: antigravity-test-agent",
      "Authorization: Bearer google-access",
      "Content-Type: application/json",
      "Accept-Encoding: gzip",
    ]);
    expect(envelopeOf(calls[0])).toEqual({ project: "project-123" });

    expect(calls[1]?.input.url.toString()).toBe(
      "https://daily-cloudcode-pa.googleapis.com/v1internal:generateContent",
    );
    expect(calls[1]?.input.headerLines).toEqual(calls[0]?.input.headerLines);
    expect(envelopeOf(calls[1])).toEqual({
      project: "project-123",
      requestId: expect.stringMatching(/^image_gen\/[0-9a-f-]{36}$/),
      request: {
        contents: [
          {
            role: "user",
            parts: [
              { text: "paint a moonlit lake" },
              { inlineData: { mimeType: "image/jpeg", data: "jpeg-ref" } },
            ],
          },
        ],
        generationConfig: { candidateCount: 1, imageConfig: { aspectRatio: "1:1" } },
      },
      model: "imagen-model",
      userAgent: "antigravity",
      requestType: "image_gen",
    });
  });

  it("uses the first valid catalog entry without preferring a later model", async () => {
    const calls = replyWith(
      () => imageReply(inlineCandidate()),
      [null, 7, " ", FLASH, NANO_BANANA],
    );

    const result = await generateImage({ prompt: "a star", transparent: false });

    expect(envelopeOf(calls[1]).model).toBe(FLASH);
    expect(result.model).toBe(FLASH);
  });

  it("requests transparency only in the existing text part", async () => {
    const calls = replyWith(() => imageReply(inlineCandidate()), [NANO_BANANA, FLASH]);

    await generateImage({ prompt: "a star", transparent: true });

    expect(calls).toHaveLength(2);
    const envelope = envelopeOf(calls[1]);
    expect(envelope.model).toBe(NANO_BANANA);
    expect(envelope.requestType).toBe("image_gen");
    expect(envelope.request).toEqual({
      contents: [
        { role: "user", parts: [{ text: "a star\nReturn a PNG with a transparent background." }] },
      ],
      generationConfig: { candidateCount: 1, imageConfig: { aspectRatio: "1:1" } },
    });
  });

  it.each([
    "A PNG with a transparent background",
    "A transparent PNG",
    "PNG com fundo transparente",
  ])("preserves an existing transparency instruction: %s", async (prompt) => {
    const calls = replyWith(() => imageReply(inlineCandidate()), [NANO_BANANA]);

    await generateImage({ prompt, transparent: true });

    expect(envelopeOf(calls[1]).request).toMatchObject({
      contents: [{ role: "user", parts: [{ text: prompt }] }],
    });
  });

  it("spends Google One AI credits only when the user turns them on", async () => {
    writeSettings(configDir, { antigravityGoogleOneAi: true });
    const calls = replyWith(() => imageReply(inlineCandidate()));

    await generateImage({ prompt: "paint a moonlit lake" });

    expect(envelopeOf(calls[1]).enabledCreditTypes).toEqual(["GOOGLE_ONE_AI"]);
  });

  for (const [size, ratio] of [
    ["1024x1024", "1:1"],
    ["1024x1536", "2:3"],
    ["1536x1024", "3:2"],
  ] satisfies [ImageSize, string][]) {
    it(`asks for ${ratio} when ${size} is requested`, async () => {
      const calls = replyWith(() => imageReply(inlineCandidate()));

      await generateImage({ prompt: "a banner", size });

      const request = envelopeOf(calls[1]).request as Record<string, unknown>;
      expect(request.generationConfig).toEqual({
        candidateCount: 1,
        imageConfig: { aspectRatio: ratio },
      });
    });
  }

  it("ties the request id to the conversation's trajectory and step", async () => {
    const calls = replyWith(() => imageReply(inlineCandidate()));
    const parentMessages: Message[] = [
      { role: "user", content: [{ type: "text", text: "draw" }] },
      { role: "assistant", content: [{ type: "text", text: "on it" }] },
    ];

    await generateImage({
      prompt: "a fox",
      context: { sessionId: "session-1", cwd: "/w", permissionMode: "default", parentMessages },
    });

    expect(envelopeOf(calls[1]).requestId).toMatch(
      /^image_gen\/\d{13}\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\/2$/,
    );
  });

  it("keeps the model version the response names", async () => {
    replyWith(() => imageReply(inlineCandidate(), { modelVersion: "imagen-model-002" }));

    const result = await generateImage({ prompt: "a fox" });

    expect(result.model).toBe("imagen-model-002");
  });

  it("reports a blocked prompt as a refusal with the service's explanation", async () => {
    replyWith(() =>
      jsonReply({
        response: {
          promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "Prompt was blocked." },
        },
      }),
    );

    const failure = await generateImage({ prompt: "blocked" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ImageGenerationRefusedError);
    expect(failure).toMatchObject({ reason: "SAFETY", message: "Prompt was blocked." });
  });

  for (const finishReason of [
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "MODEL_ARMOR",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
  ]) {
    it(`refuses a ${finishReason} candidate even when it carries image bytes`, async () => {
      replyWith(() => imageReply(inlineCandidate({ finishReason })));

      const failure = await generateImage({ prompt: "withheld" }).catch((error) => error);

      expect(failure).toBeInstanceOf(ImageGenerationRefusedError);
      expect(failure).toMatchObject({
        reason: finishReason,
        message: `The service blocked this request (${finishReason}).`,
      });
    });
  }

  for (const blockReason of ["BLOCK_REASON_UNSPECIFIED", "BLOCKED_REASON_UNSPECIFIED"]) {
    it(`treats ${blockReason} as no block`, async () => {
      replyWith(() =>
        imageReply(inlineCandidate({ finishReason: "STOP" }), { promptFeedback: { blockReason } }),
      );

      const result = await generateImage({ prompt: "fine" });

      expect(result.base64).toBe(PNG_DATA);
    });
  }

  it("reports a candidate that ended without an image as no image, not a refusal", async () => {
    replyWith(() =>
      imageReply({
        content: { parts: [{ text: "I could not draw that." }] },
        finishReason: "NO_IMAGE",
        finishMessage: "No image was produced.",
      }),
    );

    const failure = await generateImage({ prompt: "nothing" }).catch((error) => error);

    expect(failure).not.toBeInstanceOf(ImageGenerationRefusedError);
    expect(failure.message).toBe(
      "Gemini image generation response contained no supported image (NO_IMAGE: No image was produced.)",
    );
  });

  it("does not accept a media type it cannot save", async () => {
    replyWith(() =>
      imageReply({
        content: { parts: [{ inlineData: { mimeType: "image/tiff", data: "dZaiZg==" } }] },
      }),
    );

    await expect(generateImage({ prompt: "tiff" })).rejects.toThrow(
      "response contained no supported image",
    );
  });

  it("keeps an outer error payload's status, body and headers", async () => {
    const body = {
      error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ reason: "QUOTA_EXHAUSTED" }] },
    };
    replyWith(() => jsonReply(body, 429));

    const failure = await generateImage({ prompt: "spent" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect(failure).toMatchObject({ status: 429, body: JSON.stringify(body) });
    expect(failure.headers["content-type"]).toBe("application/json");
  });

  it("rejects more than three references before making a request", async () => {
    sendSpy = spyOn(transport, "sendSizedRequest").mockResolvedValue(jsonReply({}));
    const images = Array.from({ length: 4 }, (_, index) => ({
      mediaType: "image/png" as const,
      data: String(index),
    }));

    await expect(generateImage({ prompt: "combine", images })).rejects.toThrow(
      "supports at most 3 image references",
    );
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("fails when the catalog has no image model", async () => {
    sendSpy = spyOn(transport, "sendSizedRequest").mockResolvedValue(
      jsonReply({ imageGenerationModelIds: [] }),
    );

    await expect(generateImage({ prompt: "missing model" })).rejects.toThrow(
      "no Gemini image generation models are available",
    );
  });
});

describe("Gemini image cancellation", () => {
  let sendSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    sendSpy?.mockRestore();
  });

  it("sends nothing once the request is already cancelled", async () => {
    sendSpy = spyOn(transport, "sendSizedRequest").mockResolvedValue(jsonReply(CATALOG));
    const controller = new AbortController();
    controller.abort();

    await expect(
      generateImage({ prompt: "cancelled", abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(sendSpy).not.toHaveBeenCalled();
  });

  it("sends no generation request when cancelled during the catalog request", async () => {
    const controller = new AbortController();
    let calls = 0;
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      calls += 1;
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    });

    await expect(
      generateImage({ prompt: "cancelled", abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("stops when cancelled while the generation reply is still arriving", async () => {
    const controller = new AbortController();
    let calls = 0;
    async function* abortedBody(): AsyncIterable<Uint8Array> {
      controller.abort();
      yield* [];
      throw new Error("aborted");
    }
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      calls += 1;
      if (calls === 1) return jsonReply(CATALOG);
      return { status: 200, headers: new Map(), body: abortedBody() };
    });

    await expect(
      generateImage({ prompt: "cancelled", abortSignal: controller.signal }),
    ).rejects.toThrow("aborted");
    expect(calls).toBe(2);
  });
});

describe("Gemini through GenerateImage", () => {
  let sendSpy: ReturnType<typeof spyOn> | undefined;
  let configDir: string;
  let isolatedEnv: IsolatedTestEnv | undefined;

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "gemini-image-tool-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    writeSettings(configDir, { imageGenProvider: "antigravity" });
    await saveFor("antigravity", {
      accessToken: "google-access",
      refreshToken: "google-refresh",
      expiresAt: Date.now() + 60_000,
    } as never);
  });

  afterEach(() => {
    sendSpy?.mockRestore();
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  const ctx = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "tool-session",
    cwd: "/w",
  } as RequestContext;

  it("confirms transparency from a Nano Banana 3 PNG", async () => {
    const data = base64(solidPng(2, 2, [255, 0, 0, 0]));
    const candidate = { content: { parts: [{ inlineData: { mimeType: "image/png", data } }] } };
    sendSpy = spyOn(transport, "sendSizedRequest")
      .mockResolvedValue(imageReply(candidate, { modelVersion: NANO_BANANA }))
      .mockResolvedValueOnce(jsonReply({ imageGenerationModelIds: [NANO_BANANA, FLASH] }));

    const result = await GenerateImage.run(
      { id: "call-1", name: "GenerateImage", input: { prompt: "a star", transparent: true } },
      ctx,
    );

    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(result.meta).toMatchObject({
      kind: "generated_image",
      generator: "antigravity",
      model: NANO_BANANA,
      transparent: true,
    });
  });

  it.each([
    FLASH,
    `${NANO_BANANA}-preview`,
  ])("refuses transparency after catalog lookup when %s comes first", async (model) => {
    sendSpy = spyOn(transport, "sendSizedRequest").mockResolvedValue(
      jsonReply({ imageGenerationModelIds: [model, NANO_BANANA] }),
    );

    const result = await GenerateImage.run(
      { id: "call-1", name: "GenerateImage", input: { prompt: "a star", transparent: true } },
      ctx,
    );

    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain(
      `Gemini selected ${model}. Transparent backgrounds require ${NANO_BANANA}.`,
    );
  });

  async function failWith(body: unknown, status: number) {
    let calls = 0;
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      calls += 1;
      return calls === 1 ? jsonReply(CATALOG) : jsonReply(body, status);
    });
    return GenerateImage.run(
      { id: "call-1", name: "GenerateImage", input: { prompt: "a fox" } },
      ctx,
    );
  }

  it.each([
    ["QUOTA_EXHAUSTED", 429, "usage_limit", false],
    ["RATE_LIMIT_EXCEEDED", 429, "rate_limited", true],
    ["INSUFFICIENT_G1_CREDITS_BALANCE", 429, "billing", false],
  ] as const)("judges %s under the Gemini generator", async (reason, status, failure, retryable) => {
    const result = await failWith(
      { error: { code: status, message: "no images now", details: [{ reason }] } },
      status,
    );

    expect(result.is_error).toBe(true);
    expect(result.meta).toMatchObject({
      kind: "image_generation_failure",
      generator: "antigravity",
      failure,
      retryable,
      status,
    });
    expect(String(result.content)).toStartWith("image generation failed — Gemini ");
  });

  it("keeps the verification link of an account that must be verified", async () => {
    const verifyAt = "https://accounts.google.com/signin/continue?plt=verify";
    const result = await failWith(
      {
        error: {
          code: 403,
          message: "Verify your account to continue.",
          details: [{ reason: "VALIDATION_REQUIRED", metadata: { validation_url: verifyAt } }],
        },
      },
      403,
    );

    expect(result.meta).toMatchObject({
      generator: "antigravity",
      failure: "verification",
      verificationUrl: verifyAt,
    });
    expect(String(result.content)).toContain(verifyAt);
  });

  it("reports a refusal as rejected without retry advice", async () => {
    let calls = 0;
    sendSpy = spyOn(transport, "sendSizedRequest").mockImplementation(async () => {
      calls += 1;
      return calls === 1
        ? jsonReply(CATALOG)
        : imageReply(inlineCandidate({ finishReason: "IMAGE_SAFETY" }));
    });

    const result = await GenerateImage.run(
      { id: "call-2", name: "GenerateImage", input: { prompt: "a fox" } },
      ctx,
    );

    expect(result.meta).toMatchObject({
      generator: "antigravity",
      failure: "rejected",
      retryable: false,
    });
    expect(String(result.content)).toContain("Gemini refused this request (IMAGE_SAFETY)");
    expect(calls).toBe(2);
  });
});
