import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64, solidPng } from "@/engine/providers/__tests__/image-fixtures.ts";
import type { ImageRequestContext, ImageSize } from "@/engine/providers/image-generation.ts";
import GenerateImageSchema from "@/harness/tools/GenerateImage/tool.json" with { type: "json" };
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { generateImage } from "../image.ts";

let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;
const originalFetch = global.fetch;
const generated = base64(solidPng(4, 4));

const context: ImageRequestContext = {
  sessionId: "session-image-test",
  cwd: "/work/tree",
  permissionMode: "yolo",
  turnId: "turn-image-test",
};

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function captureRequests(reply: () => Response = () => okReply()): Captured[] {
  const captured: Captured[] = [];
  global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Promise.resolve(reply());
  }) as unknown as typeof fetch;
  return captured;
}

function okReply(): Response {
  return Response.json(
    { created: 1, data: [{ b64_json: generated, generation_id: "gen-77" }] },
    { headers: { "x-codex-imagegen-request-id": "imagegen-req-9" } },
  );
}

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "codex-image-test-"));
  isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  await saveFor("codex", {
    accessToken: "test-access",
    refreshToken: "test-refresh",
    accountId: "test-account",
    expiresAt: Date.now() + 60 * 60_000,
    installationId: "test-installation",
    windowId: "test-window",
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(configDir);
});

describe("Codex image request", () => {
  it("generates with an opaque background by default through the generations endpoint", async () => {
    const captured = captureRequests();

    await generateImage({ prompt: "paint a moonlit lake", context });

    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://chatgpt.com/backend-api/codex/images/generations");
    expect(captured[0]?.body).toEqual({
      prompt: "paint a moonlit lake",
      background: "opaque",
      model: "gpt-image-2",
      quality: "auto",
      size: "auto",
    });
  });

  it("sends the conversation's identity and the image turn header", async () => {
    const captured = captureRequests();

    await generateImage({ prompt: "paint a moonlit lake", context });

    const headers = captured[0]?.headers ?? {};
    expect(Object.keys(headers).sort()).toEqual(
      [
        "Accept",
        "Authorization",
        "Content-Type",
        "User-Agent",
        "chatgpt-account-id",
        "originator",
        "session-id",
        "thread-id",
        "x-codex-image-turn-id",
        "x-codex-turn-metadata",
        "x-codex-window-id",
      ].sort(),
    );
    expect(headers).toMatchObject({
      Accept: "application/json",
      Authorization: "Bearer test-access",
      "Content-Type": "application/json",
      "chatgpt-account-id": "test-account",
      originator: "Codex Desktop",
      "session-id": "session-image-test",
      "x-codex-image-turn-id": "turn-image-test",
    });
    const metadata = JSON.parse(headers["x-codex-turn-metadata"] ?? "{}");
    expect(metadata).toMatchObject({
      session_id: "session-image-test",
      turn_id: "turn-image-test",
      request_kind: "turn",
      sandbox_mode: "danger-full-access",
    });
  });

  for (const size of ["1024x1024", "1024x1536", "1536x1024"] satisfies ImageSize[]) {
    it(`sends ${size} as the exact pixel size`, async () => {
      const captured = captureRequests();

      await generateImage({ prompt: "a banner", size, context });

      expect(captured[0]?.body.size).toBe(size);
    });
  }

  it("asks for a transparent background on the wire and keeps the returned alpha", async () => {
    const greenWithAlpha = base64(solidPng(3, 3, [0, 255, 0, 128]));
    const captured = captureRequests(() =>
      Response.json({
        created: 1,
        background: "transparent",
        data: [{ b64_json: greenWithAlpha }],
        model: "gpt-image-2-codex",
        output_format: "png",
        quality: "medium",
        size: "3x3",
        usage: {},
      }),
    );

    const result = await generateImage({ prompt: "a green frog sticker", transparent: true });

    expect(captured).toHaveLength(1);
    expect(Object.keys(captured[0]?.body ?? {})).toEqual([
      "prompt",
      "background",
      "model",
      "quality",
      "size",
    ]);
    expect(captured[0]?.body).toEqual({
      prompt: "a green frog sticker",
      background: "transparent",
      model: "gpt-image-2",
      quality: "auto",
      size: "auto",
    });
    expect(result.model).toBe("gpt-image-2-codex");
    expect(result.base64).toBe(greenWithAlpha);
    expect(result.mediaType).toBe("image/png");
  });

  it("edits one reference through the edits endpoint", async () => {
    const captured = captureRequests();

    await generateImage({
      prompt: "make the sky warmer",
      images: [{ data: "cG5n", mediaType: "image/png" }],
    });

    expect(captured[0]?.url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(captured[0]?.body).toEqual({
      prompt: "make the sky warmer",
      background: "opaque",
      model: "gpt-image-2",
      quality: "auto",
      size: "auto",
      images: [{ image_url: "data:image/png;base64,cG5n" }],
    });
  });

  it("edits several references in order", async () => {
    const captured = captureRequests();

    await generateImage({
      prompt: "combine them",
      size: "1536x1024",
      images: [
        { data: "cG5n", mediaType: "image/png" },
        { data: "anBlZw==", mediaType: "image/jpeg" },
      ],
    });

    expect(captured[0]?.body.images).toEqual([
      { image_url: "data:image/png;base64,cG5n" },
      { image_url: "data:image/jpeg;base64,anBlZw==" },
    ]);
    expect(captured[0]?.body.size).toBe("1536x1024");
  });
});

describe("Codex image response", () => {
  it("keeps the image model, request id and generation id", async () => {
    captureRequests();

    const result = await generateImage({ prompt: "paint a moonlit lake" });

    expect(result).toMatchObject({
      base64: generated,
      mediaType: "image/png",
      model: "gpt-image-2",
      requestId: "imagegen-req-9",
      generationId: "gen-77",
    });
  });

  it.each([
    "",
    "   ",
    42,
  ])("falls back to the requested model for an invalid model %j", async (model) => {
    captureRequests(() => Response.json({ model, data: [{ b64_json: generated }] }));

    const result = await generateImage({ prompt: "a fox" });

    expect(result.model).toBe("gpt-image-2");
  });

  it("rejects a successful response without image bytes", async () => {
    captureRequests(() => Response.json({ created: 1, data: [] }));

    await expect(generateImage({ prompt: "empty response" })).rejects.toThrow(
      "codex image generations response contained no image",
    );
  });

  it("keeps the status, body, headers and quota stamp of a refused request", async () => {
    const resetAt = Math.floor(Date.now() / 1000) + 3_600;
    captureRequests(
      () =>
        new Response(
          JSON.stringify({
            error: { type: "usage_limit_reached", message: "limit", resets_at: resetAt },
          }),
          {
            status: 429,
            headers: { "x-codex-active-limit": "image_gen", "x-codex-imagegen-request-id": "r-1" },
          },
        ),
    );

    const failure = await generateImage({ prompt: "over the limit" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect(failure).toMatchObject({
      status: 429,
      quotaExhausted: true,
      quotaResetEpochMs: resetAt * 1000,
    });
    expect(failure.headers["x-codex-active-limit"]).toBe("image_gen");
    expect(failure.headers["x-codex-imagegen-request-id"]).toBe("r-1");
  });
});

describe("Codex image cancellation", () => {
  it("sends nothing once the request is already cancelled", async () => {
    const captured = captureRequests();
    const controller = new AbortController();
    controller.abort();

    await expect(
      generateImage({ prompt: "cancelled", abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(captured).toHaveLength(0);
  });

  it("stops reading a response cancelled mid-body without another request", async () => {
    const controller = new AbortController();
    let requests = 0;
    global.fetch = mock(() => {
      requests += 1;
      return Promise.resolve({
        status: 200,
        ok: true,
        headers: new Headers(),
        json: () => {
          controller.abort();
          return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
        },
      } as Response);
    }) as unknown as typeof fetch;

    await expect(
      generateImage({ prompt: "cancelled response", abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(requests).toBe(1);
  });
});

describe("GenerateImage schema", () => {
  it("keeps GenerateImage and exposes standard input properties", () => {
    expect(GenerateImageSchema.name).toBe("GenerateImage");
    expect(GenerateImageSchema.inputSchema.properties.referenced_image_paths.maxItems).toBe(5);
    expect(GenerateImageSchema.inputSchema.properties.num_last_images_to_include.minimum).toBe(1);
    expect(GenerateImageSchema.inputSchema.properties.num_last_images_to_include.maximum).toBe(5);
  });

  it("describes native transparency and no key-color post-processing", () => {
    const transparent = GenerateImageSchema.inputSchema.properties.transparent.description;
    expect(transparent).toContain("Codex or Gemini with Nano Banana 3");
    expect(GenerateImageSchema.inputSchema.properties.size.description).toContain(
      "automatic sizing on Codex",
    );
    expect(GenerateImageSchema.description).not.toContain("#00ff00");
    expect(GenerateImageSchema.description).not.toContain("chroma");
  });
});
