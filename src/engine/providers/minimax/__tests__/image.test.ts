import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64, jpegHeader } from "@/engine/providers/__tests__/image-fixtures.ts";
import type { ImageSize } from "@/engine/providers/image-generation.ts";
import { GenerateImage } from "@/engine/tools/builtins/generate-image.ts";
import { DEFAULT_CONFIG, saveConfig } from "@/kernel/config/config.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { generateImage } from "../image.ts";

const originalFetch = global.fetch;
const KEY_ENV = ["OTHERSIDE_MINIMAX_API_KEY", "MINIMAX_API_KEY"] as const;
const savedEnv = KEY_ENV.map((name) => process.env[name]);
let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;
const JPEG = base64(jpegHeader(1024, 1536));

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function successBody(): Record<string, unknown> {
  return {
    id: "task-1",
    data: { image_base64: [JPEG], task_id: "task-1", success_count: 1, failed_count: 0 },
    base_resp: { status_code: 0, status_msg: "success" },
  };
}

function capture(reply: () => Response = () => Response.json(successBody())): Captured[] {
  const captured: Captured[] = [];
  global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: init?.headers as Record<string, string>,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
    });
    return Promise.resolve(reply());
  }) as unknown as typeof fetch;
  return captured;
}

function baseRespFailure(statusCode: number, statusMsg: string): () => Response {
  return () =>
    Response.json({ data: null, base_resp: { status_code: statusCode, status_msg: statusMsg } });
}

beforeEach(async () => {
  for (const name of KEY_ENV) delete process.env[name];
  configDir = mkdtempSync(join(tmpdir(), "minimax-image-test-"));
  isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  await saveFor("minimax", { apiKey: "minimax-test-key" });
});

afterEach(() => {
  global.fetch = originalFetch;
  KEY_ENV.forEach((name, index) => {
    const value = savedEnv[index];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  });
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(configDir);
});

describe("MiniMax image request", () => {
  it("posts the image-01 request with the API key and inline image output", async () => {
    const captured = capture();

    const result = await generateImage({ prompt: "a lighthouse at dusk" });

    expect(captured).toHaveLength(1);
    expect(captured[0]).toEqual({
      url: "https://api.minimax.io/v1/image_generation",
      method: "POST",
      headers: {
        Authorization: "Bearer minimax-test-key",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: {
        model: "image-01",
        prompt: "a lighthouse at dusk",
        width: 1024,
        height: 1024,
        n: 1,
        response_format: "base64",
      },
    });
    expect(result).toMatchObject({
      base64: JPEG,
      mediaType: "image/jpeg",
      model: "image-01",
      generationId: "task-1",
    });
  });

  for (const size of ["1024x1024", "1024x1536", "1536x1024"] satisfies ImageSize[]) {
    it(`asks for exactly ${size}`, async () => {
      const captured = capture();

      await generateImage({ prompt: "a banner", size });

      const [width, height] = size.split("x").map(Number);
      expect(captured[0]?.body).toMatchObject({ width, height });
      expect(captured[0]?.body.aspect_ratio).toBeUndefined();
    });
  }

  it("refuses reference images before sending anything", async () => {
    const captured = capture();

    await expect(
      generateImage({ prompt: "edit", images: [{ data: JPEG, mediaType: "image/jpeg" }] }),
    ).rejects.toThrow("MiniMax image generation draws from a prompt only");
    expect(captured).toHaveLength(0);
  });

  it("treats a non-zero body status as a failure despite HTTP 200", async () => {
    capture(baseRespFailure(1008, "insufficient balance"));

    const failure = await generateImage({ prompt: "broke" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect(failure.status).toBe(200);
    expect(JSON.parse(failure.body).base_resp.status_code).toBe(1008);
  });

  it("reports images withheld by moderation as no image", async () => {
    capture(() =>
      Response.json({
        data: { image_base64: [], task_id: "t", success_count: 0, failed_count: 1 },
        base_resp: { status_code: 0, status_msg: "success" },
      }),
    );

    await expect(generateImage({ prompt: "withheld" })).rejects.toThrow(
      "1 rejected by content moderation or the model",
    );
  });

  it("refuses returned data that is not an image", async () => {
    capture(() =>
      Response.json({
        data: { image_base64: ["bm90IGFu"], task_id: "t" },
        base_resp: { status_code: 0, status_msg: "success" },
      }),
    );

    await expect(generateImage({ prompt: "junk" })).rejects.toThrow("not an image");
  });
});

describe("MiniMax through GenerateImage", () => {
  // The turn runs on Anthropic; MiniMax draws only because it was chosen.
  const ctx = {
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    effort: null,
    permissionMode: "default",
    sessionId: "minimax-tool-session",
    cwd: "/w",
  } as RequestContext;

  function run(input: Record<string, unknown> = { prompt: "a lighthouse" }) {
    return GenerateImage.run({ id: "call-mm", name: "GenerateImage", input }, ctx);
  }

  it("is not used for a MiniMax turn unless chosen", async () => {
    const captured = capture();

    const result = await GenerateImage.run(
      { id: "call-mm", name: "GenerateImage", input: { prompt: "a lighthouse" } },
      { ...ctx, provider: "minimax", model: "minimax-m3" },
    );

    expect(result.is_error).toBe(true);
    expect(String(result.content)).toContain("image generation is disabled");
    expect(captured).toHaveLength(0);
  });

  it("saves the image under the MiniMax route when chosen", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" });
    capture();

    const result = await run({ prompt: "a lighthouse", size: "1024x1536" });

    expect(result.is_error).toBeUndefined();
    expect(result.meta).toMatchObject({
      kind: "generated_image",
      generator: "minimax",
      model: "image-01",
      mediaType: "image/jpeg",
      width: 1024,
      height: 1536,
    });
    expect(String(result.content)).toStartWith(
      "Generated an image with MiniMax (image-01): 1024x1536 JPEG.",
    );
  });

  it("names the missing plan when the image model is not on it", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" });
    capture(baseRespFailure(2061, "your current token plan not support model, image-01"));

    const result = await run();

    expect(result.meta).toMatchObject({
      kind: "image_generation_failure",
      generator: "minimax",
      failure: "model_unavailable",
      retryable: false,
      code: "2061",
    });
    expect(String(result.content)).toContain(
      "MiniMax image model is not available to this account",
    );
    expect(String(result.content)).toContain("the CLI cannot see that from the API key");
    expect(String(result.content)).toContain("Do not retry automatically.");
  });

  it("reports a spent balance as billing", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" });
    capture(baseRespFailure(1008, "insufficient balance"));

    const result = await run();

    expect(result.meta).toMatchObject({
      generator: "minimax",
      failure: "billing",
      retryable: false,
    });
  });

  it("reports a throttle as retryable", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" });
    capture(baseRespFailure(1002, "rate limit exceeded"));

    const result = await run();

    expect(result.meta).toMatchObject({
      generator: "minimax",
      failure: "rate_limited",
      retryable: true,
    });
    expect(String(result.content)).toContain("A single retry may succeed.");
  });

  it("asks for a login when the key is rejected", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" });
    capture(
      () =>
        new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status: 401 }),
    );

    const result = await run();

    expect(result.meta).toMatchObject({ generator: "minimax", failure: "auth" });
    expect(String(result.content)).toContain("Run `/login minimax`.");
  });

  it("refuses a transparent background before sending anything", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "minimax" });
    const captured = capture();

    const result = await run({ prompt: "a sticker", transparent: true });

    expect(String(result.content)).toContain("transparent backgrounds need the Codex generator");
    expect(captured).toHaveLength(0);
  });
});
