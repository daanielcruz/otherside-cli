import { providerEndpoint } from "@/devtools/config.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import {
  DEFAULT_IMAGE_SIZE,
  type ImageGenerationRequest,
  type ImageGenerationResult,
  ImageRequestUnsupportedError,
  imageSizePixels,
} from "@/engine/providers/image-generation.ts";
import { sniffImageMediaType } from "@/kernel/std/image-resize.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { requestSigning } from "./auth.ts";

const IMAGE_MODEL = "image-01";
const IMAGE_GENERATION_URL = providerEndpoint(
  "minimax",
  "images",
  "https://api.minimax.io/v1/image_generation",
);
const PROVIDER_PATH = "minimax /v1/image_generation";

// Width and height pick exact pixels on this model; the image comes back inline
// rather than as a link to download.
function requestBody(req: ImageGenerationRequest): Record<string, unknown> {
  const { width, height } = imageSizePixels(req.size ?? DEFAULT_IMAGE_SIZE);
  return {
    model: IMAGE_MODEL,
    prompt: req.prompt,
    width,
    height,
    n: 1,
    response_format: "base64",
  };
}

/** A non-zero status in the body is a failure even when the HTTP status says success. */
function failedStatusCode(payload: unknown): boolean {
  const baseResp = isRecord(payload) && isRecord(payload.base_resp) ? payload.base_resp : null;
  const code = baseResp?.status_code;
  return typeof code === "number" && code !== 0;
}

function firstImage(data: Record<string, unknown> | null): string | undefined {
  const images = data && Array.isArray(data.image_base64) ? data.image_base64 : [];
  return images.find((image): image is string => typeof image === "string" && image.length > 0);
}

function noImageError(data: Record<string, unknown> | null): Error {
  const failed = typeof data?.failed_count === "number" ? data.failed_count : 0;
  return new Error(
    failed > 0
      ? `MiniMax image generation returned no image: ${failed} rejected by content moderation or the model`
      : "MiniMax image generation response contained no image",
  );
}

export async function generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
  if ((req.images ?? []).length > 0) {
    throw new ImageRequestUnsupportedError(
      "MiniMax image generation draws from a prompt only and cannot edit or follow reference images. Omit the references, or choose Codex, Grok or Gemini in /config to edit an image.",
    );
  }
  const { apiKey, connection } = await requestSigning(req.context);
  req.abortSignal?.throwIfAborted();
  const resp = await fetch(IMAGE_GENERATION_URL, {
    ...connection,
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(requestBody(req)),
    ...(req.abortSignal ? { signal: req.abortSignal } : {}),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new ProviderHttpError({
      provider: PROVIDER_PATH,
      status: resp.status,
      body: text,
      headers: resp.headers,
    });
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("MiniMax image generation returned a response that is not JSON");
  }
  if (failedStatusCode(payload)) {
    throw new ProviderHttpError({
      provider: PROVIDER_PATH,
      status: resp.status,
      body: text,
      headers: resp.headers,
    });
  }
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
  const base64 = firstImage(data);
  if (!base64) throw noImageError(data);
  const mediaType = sniffImageMediaType(Buffer.from(base64, "base64"));
  if (!mediaType) throw new Error("MiniMax image generation returned data that is not an image");
  const taskId = typeof data?.task_id === "string" && data.task_id ? data.task_id : undefined;
  return {
    base64,
    mediaType,
    model: IMAGE_MODEL,
    callId: crypto.randomUUID(),
    ...(taskId ? { generationId: taskId } : {}),
  };
}
