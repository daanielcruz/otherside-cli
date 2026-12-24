import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PNG } from "pngjs";
import {
  base64,
  jpegHeader,
  pngHeader,
  solidPng,
} from "@/engine/providers/__tests__/image-fixtures.ts";
import { ImageGenerationTimeoutError } from "@/engine/providers/image-generation.ts";
import { GenerateImage } from "@/engine/tools/builtins/generate-image.ts";
import { DEFAULT_CONFIG, saveConfig } from "@/kernel/config/config.ts";
import { setActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { type IsolatedTestEnv, isolateTestEnv } from "@/kernel/std/testing/isolate-env.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { GeneratedImageMeta, Message, ToolResult } from "@/kernel/std/types/message.ts";
import type { PastedContent, PasteStore } from "@/kernel/std/types/paste.ts";
import type { ImageGeneratorSelection } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const originalFetch = global.fetch;
let configDir: string;
let isolatedEnv: IsolatedTestEnv | undefined;

interface Captured {
  url: string;
  body: Record<string, unknown>;
}

function codexReplies(reply: () => Response): Captured[] {
  const captured: Captured[] = [];
  global.fetch = mock((url: string | URL | Request, init?: RequestInit) => {
    captured.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return Promise.resolve(reply());
  }) as unknown as typeof fetch;
  return captured;
}

function imageReply(bytes: Buffer): () => Response {
  return () => Response.json({ created: 1, data: [{ b64_json: base64(bytes) }] });
}

function context(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "codex",
    model: "gpt-5.5",
    effort: null,
    permissionMode: "default",
    sessionId: "generate-image-session",
    cwd: "/work",
    ...overrides,
  } as RequestContext;
}

function run(input: Record<string, unknown>, ctx: RequestContext = context()): Promise<ToolResult> {
  return GenerateImage.run({ id: "call-gen", name: "GenerateImage", input }, ctx);
}

/** A session image list that numbers what it is given, as the interactive one does. */
function imageList(): PasteStore {
  const items = new Map<number, PastedContent>();
  return {
    add(item) {
      const id = items.size + 1;
      items.set(id, { id, ...item });
      return { id, placeholder: `[Image #${id}]` };
    },
    get: (id) => items.get(id),
    list: () => [...items.values()],
    clear: () => items.clear(),
  };
}

async function selectGenerator(selection: ImageGeneratorSelection): Promise<void> {
  await saveConfig({ ...DEFAULT_CONFIG, imageGenProvider: selection });
}

beforeEach(async () => {
  configDir = mkdtempSync(join(tmpdir(), "generate-image-test-"));
  isolatedEnv = isolateTestEnv({ root: configDir, configDir, remoteHomeDir: configDir });
  await saveFor("codex", {
    accessToken: "codex-access",
    refreshToken: "codex-refresh",
    accountId: "codex-account",
    expiresAt: Date.now() + 60 * 60_000,
    installationId: "codex-installation",
    windowId: "codex-window",
  });
  await saveFor("xai", {
    accessToken: "xai-access",
    refreshToken: "xai-refresh",
    expiresAt: Date.now() + 60 * 60_000,
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  setActivePasteStore(null);
  isolatedEnv?.restore();
  isolatedEnv = undefined;
  removeScratch(configDir);
});

describe("GenerateImage result", () => {
  it("names the anchor, the generator's image model, the real size and the saved path", async () => {
    setActivePasteStore(imageList());
    const returned = pngHeader(2048, 3072);
    codexReplies(imageReply(returned));

    const result = await run({ prompt: "a tall poster", size: "1024x1536" });

    const meta = result.meta as GeneratedImageMeta;
    expect(meta).toMatchObject({
      kind: "generated_image",
      mediaType: "image/png",
      width: 2048,
      height: 3072,
      generator: "codex",
      model: "gpt-image-2",
      transparent: false,
      imageRef: 1,
    });
    expect(meta.path.startsWith(join(configDir, "image-cache", "gen-"))).toBe(true);
    expect(result.content).toBe(
      `Generated [Image #1] with Codex (gpt-image-2): 2048x3072 PNG.\nSaved to ${meta.path}`,
    );
    expect(readFileSync(meta.path).equals(returned)).toBe(true);
  });

  it("works without a session image list", async () => {
    codexReplies(imageReply(jpegHeader(640, 480)));

    const result = await run({ prompt: "a landscape" });

    const meta = result.meta as GeneratedImageMeta;
    expect(meta.imageRef).toBeUndefined();
    expect(String(result.content)).toStartWith(
      "Generated an image with Codex (gpt-image-2): 640x480 JPEG.",
    );
  });
});

describe("GenerateImage transparency", () => {
  it("uses native Codex transparency instead of the saved generator and preserves alpha", async () => {
    await selectGenerator("xai");
    const greenSubject = solidPng(4, 4, [0, 255, 0, 96]);
    const captured = codexReplies(imageReply(greenSubject));

    const result = await run({ prompt: "a green frog sticker", transparent: true });

    expect(captured[0]?.body).toMatchObject({
      prompt: "a green frog sticker",
      background: "transparent",
    });
    const meta = result.meta as GeneratedImageMeta;
    expect(meta.transparent).toBe(true);
    const saved = PNG.sync.read(readFileSync(meta.path));
    expect([...saved.data.subarray(0, 4)]).toEqual([0, 255, 0, 96]);
    expect(String(result.content)).toContain("4x4 PNG, transparent background.");
  });

  it.each([
    ["opaque PNG", solidPng(2, 2, [0, 255, 0, 255])],
    ["undecodable PNG", pngHeader(2, 2)],
    ["JPEG", jpegHeader(2, 2)],
  ] as const)("saves %s bytes unchanged without claiming transparency or retrying", async (_, bytes) => {
    const captured = codexReplies(imageReply(bytes));

    const result = await run({ prompt: "a sticker", transparent: true });

    expect(captured).toHaveLength(1);
    expect(result.is_error).not.toBe(true);
    const meta = result.meta as GeneratedImageMeta;
    expect(meta.transparent).toBe(false);
    expect(readFileSync(meta.path).equals(bytes)).toBe(true);
    expect(String(result.content)).toContain(
      "Transparency was not confirmed. Do not retry automatically.",
    );
    expect(String(result.content)).not.toContain("transparent background");
    expect(String(result.content)).toEndWith(`Saved to ${meta.path}`);
  });

  it("sends an ordinary request as an opaque background", async () => {
    const captured = codexReplies(imageReply(solidPng(2, 2)));

    await run({ prompt: "a meadow" });

    expect(captured[0]?.body.background).toBe("opaque");
  });

  it("refuses a transparent request to a generator without one before sending", async () => {
    await selectGenerator("xai");
    const captured = codexReplies(imageReply(solidPng(2, 2)));

    const result = await run(
      { prompt: "a sticker", transparent: true },
      context({ provider: "anthropic" }),
    );

    expect(result).toEqual({
      tool_use_id: "call-gen",
      content:
        "transparent backgrounds need the Codex generator or Gemini with Nano Banana 3. Grok does not support `transparent`.",
      is_error: true,
    });
    expect(captured).toHaveLength(0);
  });
});

describe("GenerateImage sizes", () => {
  it("refuses a size the generator cannot produce instead of drawing a square", async () => {
    const captured = codexReplies(imageReply(solidPng(2, 2)));

    const result = await run({ prompt: "a poster", size: "800x600" });

    expect(result.is_error).toBe(true);
    expect(result.content).toBe(
      "`800x600` is not a size Codex can produce. Pass one of 1024x1024, 1024x1536, 1536x1024: Codex draws exactly 1024x1024, 1024x1536 or 1536x1024 pixels. No image was cropped or resized to fake another size.",
    );
    expect(captured).toHaveLength(0);
  });

  it("says what Grok makes of a size when refusing one", async () => {
    await selectGenerator("xai");

    const result = await run(
      { prompt: "a poster", size: "auto" },
      context({ provider: "anthropic" }),
    );

    expect(String(result.content)).toContain(
      "Grok draws the 1:1, 2:3 or 3:2 aspect ratio at about 1K pixels",
    );
  });
});

describe("GenerateImage conversation images", () => {
  function writeImage(name: string, bytes: Buffer): string {
    const path = join(configDir, name);
    writeFileSync(path, bytes);
    return path;
  }

  function history(savedPath: string): Message[] {
    return [
      {
        role: "user",
        content: [
          { type: "text", text: "[Image #1] make this warmer" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "cGFzdGVk" } },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "gen-old", name: "GenerateImage", input: { prompt: "warm" } },
          { type: "tool_use", id: "gen-failed", name: "GenerateImage", input: { prompt: "x" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "gen-old",
            content: `Generated [Image #2] with Codex (gpt-image-2): 2x2 PNG.\nSaved to ${savedPath}`,
          },
          {
            type: "tool_result",
            tool_use_id: "gen-failed",
            content: `Saved to ${savedPath}`,
            is_error: true,
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "/x" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "read-1",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: "image/jpeg", data: "cmVhZA==" },
              },
            ],
          },
        ],
      },
    ];
  }

  it("reads the last images from this conversation, oldest first, never the paste list", async () => {
    const generated = solidPng(2, 2, [200, 10, 10, 255]);
    const savedPath = writeImage("earlier.png", generated);
    const pastes = imageList();
    pastes.add({
      type: "image",
      content: "ZHJhZnQ=",
      mediaType: "image/png",
      sourcePath: "/draft",
    });
    setActivePasteStore(pastes);
    const captured = codexReplies(imageReply(solidPng(2, 2)));

    await run(
      { prompt: "combine them", num_last_images_to_include: 3 },
      context({ parentMessages: history(savedPath) }),
    );

    expect(captured[0]?.url).toBe("https://chatgpt.com/backend-api/codex/images/edits");
    expect(captured[0]?.body.images).toEqual([
      { image_url: "data:image/png;base64,cGFzdGVk" },
      { image_url: `data:image/png;base64,${base64(generated)}` },
      { image_url: "data:image/jpeg;base64,cmVhZA==" },
    ]);
  });

  it("takes only as many as asked, newest first", async () => {
    const savedPath = writeImage("earlier.png", solidPng(2, 2));
    const captured = codexReplies(imageReply(solidPng(2, 2)));

    await run(
      { prompt: "refine", num_last_images_to_include: 1 },
      context({ parentMessages: history(savedPath) }),
    );

    expect(captured[0]?.body.images).toEqual([{ image_url: "data:image/jpeg;base64,cmVhZA==" }]);
  });

  it("finds nothing in an empty conversation even when the paste list holds images", async () => {
    const pastes = imageList();
    pastes.add({
      type: "image",
      content: "ZHJhZnQ=",
      mediaType: "image/png",
      sourcePath: "/draft",
    });
    setActivePasteStore(pastes);
    const captured = codexReplies(imageReply(solidPng(2, 2)));

    const result = await run(
      { prompt: "refine", num_last_images_to_include: 1 },
      context({ parentMessages: [] }),
    );

    expect(result.content).toBe(
      "requested the last 1 conversation images, but only 0 were available",
    );
    expect(captured).toHaveLength(0);
  });

  it("reads an earlier result that named only its saved path", async () => {
    const savedPath = writeImage("bare.png", solidPng(2, 2));
    const captured = codexReplies(imageReply(solidPng(2, 2)));
    const parentMessages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "gen-bare", name: "GenerateImage", input: {} }],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "gen-bare", content: savedPath }],
      },
    ];

    await run({ prompt: "refine", num_last_images_to_include: 1 }, context({ parentMessages }));

    expect(captured[0]?.body.images).toHaveLength(1);
  });
});

describe("GenerateImage failures", () => {
  it("judges a spent image quota under the selected generator, not the turn's provider", async () => {
    await selectGenerator("codex");
    const resetAt = Math.floor(Date.now() / 1000) + 7_200;
    codexReplies(
      () =>
        new Response(
          JSON.stringify({
            error: {
              type: "usage_limit_reached",
              message: "Image limit reached",
              resets_at: resetAt,
            },
          }),
          { status: 429, headers: { "x-codex-imagegen-request-id": "imagegen-42" } },
        ),
    );

    const result = await run({ prompt: "one more" }, context({ provider: "anthropic" }));

    expect(result.is_error).toBe(true);
    expect(result.meta).toEqual({
      kind: "image_generation_failure",
      generator: "codex",
      failure: "usage_limit",
      retryable: false,
      status: 429,
      code: "usage_limit_reached",
      resetEpochMs: resetAt * 1000,
      requestId: "imagegen-42",
    });
    expect(String(result.content)).toStartWith(
      "image generation failed — Codex image usage limit is reached: Image limit reached",
    );
    expect(String(result.content)).toContain("(request imagegen-42).");
    expect(String(result.content)).toEndWith("Do not retry automatically.");
  });

  it("asks for the generator's login when its credentials are refused", async () => {
    await selectGenerator("codex");
    codexReplies(() => new Response("token expired", { status: 401 }));

    const result = await run({ prompt: "expired" }, context({ provider: "anthropic" }));

    expect(result.meta).toMatchObject({ generator: "codex", failure: "auth", status: 401 });
    expect(String(result.content)).toContain("Run `/login codex`.");
  });

  it("calls a server fault a temporary failure worth one retry", async () => {
    codexReplies(() => new Response("upstream", { status: 503 }));

    const result = await run({ prompt: "flaky" });

    expect(result.meta).toMatchObject({
      generator: "codex",
      failure: "transient",
      retryable: true,
    });
    expect(String(result.content)).toEndWith("A single retry may succeed.");
  });

  it("reports the user's stop as a cancellation and sends nothing", async () => {
    const captured = codexReplies(imageReply(solidPng(2, 2)));
    const controller = new AbortController();
    controller.abort();

    const result = await run({ prompt: "stop" }, context({ abortSignal: controller.signal }));

    expect(result).toEqual({
      tool_use_id: "call-gen",
      content: "image generation cancelled by the user. Do not retry automatically.",
      is_error: true,
      meta: {
        kind: "image_generation_failure",
        generator: "codex",
        failure: "cancelled",
        retryable: false,
      },
    });
    expect(captured).toHaveLength(0);
  });

  it("reports the deadline as a timeout, distinct from a cancellation", async () => {
    global.fetch = mock(() =>
      Promise.reject(new ImageGenerationTimeoutError("codex", 300_000)),
    ) as unknown as typeof fetch;

    const result = await run({ prompt: "slow" });

    expect(result.content).toBe(
      "image generation timed out: Codex returned no image within the 300-second generation deadline. The request was ended by the deadline, not cancelled. Retry at most once; a simpler prompt can finish sooner.",
    );
    expect(result.meta).toMatchObject({ failure: "timed_out", retryable: true });
  });

  it("asks for the selected generator's login before sending anything", async () => {
    await selectGenerator("zai");

    const result = await run({ prompt: "a fox" }, context({ provider: "anthropic" }));

    expect(result.content).toBe("image generation requires Z.AI credentials. Run `/login zai`.");
  });
});
