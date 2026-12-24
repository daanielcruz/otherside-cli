import { providerEndpoint } from "@/devtools/config.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import {
  DEFAULT_IMAGE_SIZE,
  type ImageGenerationRequest,
  type ImageGenerationResult,
  ImageRequestUnsupportedError,
  imageGeneratorLabel,
} from "@/engine/providers/image-generation.ts";
import { sniffImageMediaType } from "@/kernel/std/image-resize.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { zaiRequestSigning } from "./auth.ts";

const GENERATOR_LABEL = imageGeneratorLabel("zai");
const IMAGE_MODEL = "glm-image";
const IMAGE_GENERATION_URL = providerEndpoint(
  "zai",
  "images",
  "https://api.z.ai/api/paas/v4/images/generations",
);
const PROVIDER_PATH = "zai /paas/v4/images/generations";
/** A downloaded image larger than this is refused instead of being held in memory. */
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** The image the response carries inline, or else the link it is published at. */
function returnedImage(payload: unknown): { base64: string } | { url: string } | null {
  const first = isRecord(payload) && Array.isArray(payload.data) ? payload.data[0] : undefined;
  if (!isRecord(first)) return null;
  if (typeof first.b64_json === "string" && first.b64_json.length > 0) {
    return { base64: first.b64_json };
  }
  if (typeof first.url === "string" && first.url.length > 0) return { url: first.url };
  return null;
}

// The link is fetched without the API key: it is a published file, not an API call.
async function downloadImage(url: string, signal: AbortSignal | undefined): Promise<Buffer> {
  if (!url.startsWith("https://")) {
    throw new Error(`${GENERATOR_LABEL} image generation returned an image link that is not HTTPS`);
  }
  const resp = await fetch(url, signal ? { signal } : {});
  if (!resp.ok)
    throw new Error(`could not download the ${GENERATOR_LABEL} image (HTTP ${resp.status})`);
  const sizeError = `the ${GENERATOR_LABEL} image is larger than ${MAX_IMAGE_BYTES / (1024 * 1024)} MiB`;
  const declared = Number(resp.headers.get("content-length") ?? "0");
  if (declared > MAX_IMAGE_BYTES) throw new Error(sizeError);
  const bytes = Buffer.from(await resp.arrayBuffer());
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(sizeError);
  return bytes;
}

export async function generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
  if ((req.images ?? []).length > 0) {
    throw new ImageRequestUnsupportedError(
      `${GENERATOR_LABEL} GLM-Image draws from a prompt only and cannot edit or follow reference images. Omit the references, or choose Codex, Grok or Gemini in /config to edit an image.`,
    );
  }
  const { chatCredential: apiKey, connection } = await zaiRequestSigning(req.context);
  req.abortSignal?.throwIfAborted();
  const resp = await fetch(IMAGE_GENERATION_URL, {
    ...connection,
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      model: IMAGE_MODEL,
      prompt: req.prompt,
      size: req.size ?? DEFAULT_IMAGE_SIZE,
    }),
    ...(req.abortSignal ? { signal: req.abortSignal } : {}),
  });
  const text = await resp.text();
  const payload = jsonOrNull(text);
  if (!resp.ok || (isRecord(payload) && isRecord(payload.error))) {
    throw new ProviderHttpError({
      provider: PROVIDER_PATH,
      status: resp.status,
      body: text,
      headers: resp.headers,
    });
  }
  const image = returnedImage(payload);
  if (!image) throw new Error(`${GENERATOR_LABEL} image generation response contained no image`);
  const bytes =
    "base64" in image
      ? Buffer.from(image.base64, "base64")
      : await downloadImage(image.url, req.abortSignal);
  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType)
    throw new Error(`${GENERATOR_LABEL} image generation returned data that is not an image`);
  return {
    base64: bytes.toString("base64"),
    mediaType,
    model: IMAGE_MODEL,
    callId: crypto.randomUUID(),
  };
}
