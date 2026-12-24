import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64, pngHeader } from "@/engine/providers/__tests__/image-fixtures.ts";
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
let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;
const PNG = pngHeader(1536, 1024);
const IMAGE_LINK = "https://images.z.ai.invalid/generated/fox.png";

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Record<string, unknown>;
}

function capture(reply: (url: string) => Response): Captured[] {
  const captured: Captured[] = [];
  global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
    captured.push({
      url: String(url),
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      ...(init?.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
    });
    return Promise.resolve(reply(String(url)));
  }) as unknown as typeof fetch;
  return captured;
}

function linkThenBytes(url: string): Response {
  if (url === IMAGE_LINK) return new Response(PNG, { headers: { "content-type": "image/png" } });
  return Response.json({ created: 1, data: [{ url: IMAGE_LINK }] });
}

function zaiError(code: string, message: string, status: number): () => Response {
  return () => Response.json({ error: { code, message } }, { status });
}

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "zai-image-test-"));
  isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  await saveFor("zai", { apiKey: "zai-id.zai-secret" });
});

afterEach(() => {
  global.fetch = originalFetch;
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(configDir);
});

describe("Z.AI image request", () => {
  it("posts GLM-Image and downloads the published image without the key", async () => {
    const captured = capture(linkThenBytes);

    const result = await generateImage({ prompt: "a red fox in snow", size: "1536x1024" });

    expect(captured).toEqual([
      {
        url: "https://api.z.ai/api/paas/v4/images/generations",
        method: "POST",
        headers: {
          Authorization: "Bearer zai-id.zai-secret",
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: { model: "glm-image", prompt: "a red fox in snow", size: "1536x1024" },
      },
      { url: IMAGE_LINK, method: "GET", headers: {} },
    ]);
    expect(result).toMatchObject({
      base64: base64(PNG),
      mediaType: "image/png",
      model: "glm-image",
    });
  });

  for (const size of ["1024x1024", "1024x1536", "1536x1024"] satisfies ImageSize[]) {
    it(`asks for exactly ${size}`, async () => {
      const captured = capture(linkThenBytes);

      await generateImage({ prompt: "a banner", size });

      expect(captured[0]?.body?.size).toBe(size);
    });
  }

  it("asks for the default square when no size is named", async () => {
    const captured = capture(linkThenBytes);

    await generateImage({ prompt: "a banner" });

    expect(captured[0]?.body?.size).toBe("1024x1024");
  });

  it("uses inline image data without downloading", async () => {
    const captured = capture(() => Response.json({ data: [{ b64_json: base64(PNG) }] }));

    const result = await generateImage({ prompt: "inline" });

    expect(captured).toHaveLength(1);
    expect(result.base64).toBe(base64(PNG));
  });

  it("refuses an image link that is not HTTPS", async () => {
    const captured = capture(() =>
      Response.json({ data: [{ url: "http://plain.invalid/x.png" }] }),
    );

    await expect(generateImage({ prompt: "plain" })).rejects.toThrow("not HTTPS");
    expect(captured).toHaveLength(1);
  });

  it("refuses a download that is not an image", async () => {
    capture((url) =>
      url === IMAGE_LINK
        ? new Response("<html>gone</html>")
        : Response.json({ data: [{ url: IMAGE_LINK }] }),
    );

    await expect(generateImage({ prompt: "gone" })).rejects.toThrow("not an image");
  });

  it("refuses reference images before sending anything", async () => {
    const captured = capture(linkThenBytes);

    await expect(
      generateImage({ prompt: "edit", images: [{ data: base64(PNG), mediaType: "image/png" }] }),
    ).rejects.toThrow("Z.AI GLM-Image draws from a prompt only");
    expect(captured).toHaveLength(0);
  });

  it("keeps the status and body of a refused request", async () => {
    capture(zaiError("1113", "Insufficient balance or no resource package.", 429));

    const failure = await generateImage({ prompt: "broke" }).catch((error) => error);

    expect(failure).toBeInstanceOf(ProviderHttpError);
    expect(failure.status).toBe(429);
    expect(JSON.parse(failure.body).error.code).toBe("1113");
  });
});

describe("Z.AI through GenerateImage", () => {
  const ctx = {
    provider: "anthropic",
    model: "claude-opus-5-5",
    effort: null,
    permissionMode: "default",
    sessionId: "zai-tool-session",
    cwd: "/w",
  } as RequestContext;

  function run(input: Record<string, unknown> = { prompt: "a fox" }) {
    return GenerateImage.run({ id: "call-zai", name: "GenerateImage", input }, ctx);
  }

  it("is not used for a Z.AI turn unless chosen", async () => {
    const captured = capture(linkThenBytes);

    const result = await GenerateImage.run(
      { id: "call-zai", name: "GenerateImage", input: { prompt: "a fox" } },
      { ...ctx, provider: "zai", model: "glm-5.3" },
    );

    expect(String(result.content)).toContain("image generation is disabled");
    expect(captured).toHaveLength(0);
  });

  it("saves the image under the Z.AI route when chosen", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "zai" });
    capture(linkThenBytes);

    const result = await run({ prompt: "a fox", size: "1536x1024" });

    expect(result.meta).toMatchObject({
      kind: "generated_image",
      generator: "zai",
      model: "glm-image",
      mediaType: "image/png",
      width: 1536,
      height: 1024,
    });
  });

  it("explains that image use is billed apart from the coding plan", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "zai" });
    capture(zaiError("1113", "Insufficient balance or no resource package.", 429));

    const result = await run();

    expect(result.meta).toMatchObject({
      kind: "image_generation_failure",
      generator: "zai",
      failure: "billing",
      retryable: false,
      status: 429,
      code: "1113",
    });
    expect(String(result.content)).toContain("Z.AI account is out of credits");
    expect(String(result.content)).toContain(
      "GLM-Image is billed to the Z.AI API account, which a GLM Coding Plan does not necessarily include",
    );
  });

  it("reports a model the account cannot use as unavailable", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "zai" });
    capture(zaiError("1211", "Unknown Model, please check the model code.", 400));

    const result = await run();

    expect(result.meta).toMatchObject({ generator: "zai", failure: "model_unavailable" });
  });

  it("reports a content refusal as rejected", async () => {
    await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: "zai" });
    capture(zaiError("1301", "Unsafe content detected.", 400));

    const result = await run();

    expect(result.meta).toMatchObject({ generator: "zai", failure: "rejected", retryable: false });
  });
});
