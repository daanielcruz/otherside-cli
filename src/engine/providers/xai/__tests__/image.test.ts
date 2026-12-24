import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  base64,
  noisyPng,
  pngHeader,
  solidPng,
  tinyGif,
} from "@/engine/providers/__tests__/image-fixtures.ts";
import {
  ImageRequestUnsupportedError,
  type ImageSize,
} from "@/engine/providers/image-generation.ts";
import { readImageDimensions, sniffImageMediaType } from "@/kernel/std/image-resize.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { generateImage } from "../image.ts";

const originalFetch = global.fetch;
let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;
const MAX_REFERENCE_BYTES = 400 * 1024;

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function captureImageRequests(): Captured[] {
  const captured: Captured[] = [];
  global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Promise.resolve(jsonResponse({ data: [{ b64_json: "generated-jpeg" }] }));
  }) as unknown as typeof fetch;
  return captured;
}

/** The bytes a data URL in the request carries. */
function sentBytes(reference: unknown): Buffer {
  const url = (reference as { url: string }).url;
  return Buffer.from(url.slice(url.indexOf(",") + 1), "base64");
}

describe("xai image generation", () => {
  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "xai-image-test-"));
    isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
    await saveFor("xai", {
      accessToken: "xai-access",
      refreshToken: "xai-refresh",
      expiresAt: Date.now() + 10 * 60_000,
    });
    global.fetch = originalFetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    isolatedEnv?.restore();
    isolatedEnv = undefined;
    removeScratch(configDir);
  });

  it("generates through the Imagine API with the client and session headers", async () => {
    const captured = captureImageRequests();

    const result = await generateImage({
      prompt: "paint a moonlit lake",
      size: "1536x1024",
      context: { sessionId: "grok-session", cwd: "/work", permissionMode: "default" },
    });

    expect(result).toMatchObject({
      base64: "generated-jpeg",
      mediaType: "image/jpeg",
      model: "grok-imagine-image-quality",
    });
    expect(captured[0]?.url).toBe("https://api.x.ai/v1/images/generations");
    expect(captured[0]?.headers).toEqual({
      Authorization: "Bearer xai-access",
      "User-Agent": "xai-grok-build/1.0.34",
      "Content-Type": "application/json",
      Accept: "application/json",
      "x-grok-client-version": "1.0.34",
      "x-grok-client-identifier": "grok-shell",
      "x-grok-session-id": "grok-session",
    });
    expect(captured[0]?.body).toEqual({
      model: "grok-imagine-image-quality",
      prompt: "paint a moonlit lake",
      n: 1,
      resolution: "1k",
      response_format: "b64_json",
      aspect_ratio: "3:2",
    });
  });

  for (const [size, ratio] of [
    ["1024x1024", "1:1"],
    ["1024x1536", "2:3"],
    ["1536x1024", "3:2"],
  ] satisfies [ImageSize, string][]) {
    it(`asks for ${ratio} when ${size} is requested`, async () => {
      const captured = captureImageRequests();

      await generateImage({ prompt: "a banner", size });

      expect(captured[0]?.body.aspect_ratio).toBe(ratio);
    });
  }

  it("edits one small reference unchanged and leaves its aspect ratio alone", async () => {
    const captured = captureImageRequests();
    const reference = base64(solidPng(8, 8));

    await generateImage({
      prompt: "make it warmer",
      images: [{ mediaType: "image/png", data: reference }],
    });

    expect(captured[0]?.url).toBe("https://api.x.ai/v1/images/edits");
    expect(captured[0]?.body).toEqual({
      model: "grok-imagine-image-quality",
      prompt: "make it warmer",
      n: 1,
      resolution: "1k",
      response_format: "b64_json",
      image: { url: `data:image/png;base64,${reference}` },
    });
  });

  it("edits several references with an explicit aspect ratio", async () => {
    const captured = captureImageRequests();
    const first = base64(solidPng(4, 6));
    const second = base64(solidPng(6, 4));

    await generateImage({
      prompt: "combine them",
      size: "1024x1536",
      images: [
        { mediaType: "image/png", data: first },
        { mediaType: "image/png", data: second },
      ],
    });

    expect(captured[0]?.body).toEqual({
      model: "grok-imagine-image-quality",
      prompt: "combine them",
      n: 1,
      resolution: "1k",
      response_format: "b64_json",
      images: [
        { url: `data:image/png;base64,${first}` },
        { url: `data:image/png;base64,${second}` },
      ],
      aspect_ratio: "2:3",
    });
  });

  it("labels a reference by what its bytes are, not what it was called", async () => {
    const captured = captureImageRequests();
    const png = base64(solidPng(8, 8));

    await generateImage({ prompt: "fix it", images: [{ mediaType: "image/jpeg", data: png }] });

    expect((captured[0]?.body.image as { url: string }).url).toBe(`data:image/png;base64,${png}`);
  });

  it("shrinks a multi-megabyte reference under the edit budget", async () => {
    const captured = captureImageRequests();
    const large = noisyPng(1500, 1000);
    expect(large.length).toBeGreaterThan(2 * 1024 * 1024);

    await generateImage({
      prompt: "make it warmer",
      images: [{ mediaType: "image/png", data: base64(large) }],
    });

    const sent = sentBytes(captured[0]?.body.image);
    const mediaType = sniffImageMediaType(sent);
    expect(sent.length).toBeLessThanOrEqual(MAX_REFERENCE_BYTES);
    expect(mediaType === "image/png" || mediaType === "image/jpeg").toBe(true);
    const dimensions = mediaType ? readImageDimensions(sent, mediaType) : null;
    expect(Math.max(dimensions?.width ?? 0, dimensions?.height ?? 0)).toBeLessThanOrEqual(768);
  });

  it.if(process.platform === "darwin")("re-encodes a GIF reference as PNG or JPEG", async () => {
    const captured = captureImageRequests();

    await generateImage({
      prompt: "animate nothing",
      images: [{ mediaType: "image/gif", data: base64(tinyGif()) }],
    });

    const mediaType = sniffImageMediaType(sentBytes(captured[0]?.body.image));
    expect(mediaType === "image/png" || mediaType === "image/jpeg").toBe(true);
  });

  it("refuses a reference too large to decode before sending anything", async () => {
    const captured = captureImageRequests();

    const failure = generateImage({
      prompt: "edit",
      images: [{ mediaType: "image/png", data: base64(pngHeader(4000, 4000)) }],
    });

    await expect(failure).rejects.toBeInstanceOf(ImageRequestUnsupportedError);
    await expect(failure).rejects.toThrow("too large to process (4000×4000 pixels)");
    expect(captured).toHaveLength(0);
  });

  it("refuses a reference that is not an image before sending anything", async () => {
    const captured = captureImageRequests();

    await expect(
      generateImage({ prompt: "edit", images: [{ mediaType: "image/png", data: "bm90IGFu" }] }),
    ).rejects.toThrow("is not a PNG, JPEG, GIF or WebP image");
    expect(captured).toHaveLength(0);
  });

  it("refuses a size a single-reference edit cannot produce", async () => {
    const captured = captureImageRequests();

    await expect(
      generateImage({
        prompt: "widen it",
        size: "1536x1024",
        images: [{ mediaType: "image/png", data: base64(solidPng(10, 10)) }],
      }),
    ).rejects.toThrow("Grok keeps the aspect ratio of a single reference image (10x10)");
    expect(captured).toHaveLength(0);
  });

  it("accepts a size that matches the single reference's shape", async () => {
    const captured = captureImageRequests();

    await generateImage({
      prompt: "touch it up",
      size: "1024x1536",
      images: [{ mediaType: "image/png", data: base64(solidPng(20, 30)) }],
    });

    expect(captured[0]?.body.aspect_ratio).toBeUndefined();
    expect(captured[0]?.body.image).toBeDefined();
  });

  it("rejects more than three references before making a request", async () => {
    const captured = captureImageRequests();

    await expect(
      generateImage({
        prompt: "combine them",
        images: [1, 2, 3, 4].map(() => ({
          mediaType: "image/png" as const,
          data: base64(solidPng(2, 2)),
        })),
      }),
    ).rejects.toThrow("Grok image generation supports at most 3 image references");
    expect(captured).toHaveLength(0);
  });

  it("refreshes once and retries an unauthorized image request", async () => {
    let requests = 0;
    let refreshCalls = 0;
    let lastAuthorization = "";
    global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("/oauth2/token")) {
        refreshCalls++;
        return Promise.resolve(
          jsonResponse({
            access_token: "refreshed-access",
            refresh_token: "refreshed-refresh",
            expires_in: 3600,
          }),
        );
      }
      requests++;
      lastAuthorization = (init?.headers as Record<string, string>).Authorization ?? "";
      if (requests === 1) return Promise.resolve(new Response("expired", { status: 401 }));
      return Promise.resolve(jsonResponse({ data: [{ b64_json: "refreshed-jpeg" }] }));
    }) as unknown as typeof fetch;

    const result = await generateImage({ prompt: "refresh me" });

    expect(result.base64).toBe("refreshed-jpeg");
    expect(requests).toBe(2);
    expect(refreshCalls).toBe(1);
    expect(lastAuthorization).toBe("Bearer refreshed-access");
  });

  it("does not replay the request when cancelled during the refresh", async () => {
    const controller = new AbortController();
    let requests = 0;
    global.fetch = mock((url: string | URL | Request) => {
      if (String(url).includes("/oauth2/token")) {
        controller.abort();
        return Promise.resolve(
          jsonResponse({ access_token: "late", refresh_token: "late", expires_in: 3600 }),
        );
      }
      requests++;
      return Promise.resolve(new Response("expired", { status: 401 }));
    }) as unknown as typeof fetch;

    await expect(
      generateImage({ prompt: "cancel me", abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(requests).toBe(1);
  });

  it("reports missing image data", async () => {
    global.fetch = mock(() =>
      Promise.resolve(jsonResponse({ data: [] })),
    ) as unknown as typeof fetch;

    await expect(generateImage({ prompt: "empty" })).rejects.toThrow(
      "xai image generations response contained no image",
    );
  });

  it("keeps the status and headers of an unauthorized request it could not refresh", async () => {
    global.fetch = mock(() =>
      Promise.resolve(new Response("expired", { status: 401, headers: { "x-trace": "t-1" } })),
    ) as unknown as typeof fetch;

    const failure = await generateImage({ prompt: "expired" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect(failure).toMatchObject({ status: 401, body: "expired" });
    expect(failure.headers["x-trace"]).toBe("t-1");
  });

  it("sends nothing once the request is already cancelled", async () => {
    const captured = captureImageRequests();
    const controller = new AbortController();
    controller.abort();

    await expect(
      generateImage({ prompt: "cancelled", abortSignal: controller.signal }),
    ).rejects.toThrow();
    expect(captured).toHaveLength(0);
  });
});
