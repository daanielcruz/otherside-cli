import { providerEndpoint } from "@/devtools/config.ts";
import { resolveSessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { ProviderHttpError } from "@/engine/providers/_shared/retry.ts";
import {
  DEFAULT_IMAGE_SIZE,
  type ImageGenerationInput,
  type ImageGenerationRequest,
  type ImageGenerationResult,
  ImageRequestUnsupportedError,
  type ImageSize,
  imageSizeAspectRatio,
  imageSizePixels,
} from "@/engine/providers/image-generation.ts";
import {
  ImageUnsendableError,
  type ReencodeBudget,
  readImageDimensions,
  reencodeWithinBudget,
  sniffImageMediaType,
} from "@/kernel/std/image-resize.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { currentTokens, forceRefreshTokens } from "./auth.ts";
import { GROK_CLIENT_IDENTIFIER, GROK_CLIENT_VERSION } from "./fingerprint.ts";

const IMAGE_MODEL = "grok-imagine-image-quality";
const IMAGES_BASE_URL = providerEndpoint("xai", "images", "https://api.x.ai/v1/images");
const MAX_REFERENCES = 3;

// The edit endpoint refuses large references, so each one is shaped before it is
// sent: a small PNG or JPEG goes as it is, anything else is re-encoded to fit.
const REFERENCE_BUDGET: ReencodeBudget = {
  maxBytes: 400 * 1024,
  maxSide: 768,
  minSide: 256,
  jpegQualities: [80, 65, 50, 35],
};
/** Larger references are refused rather than decoded. */
const MAX_REFERENCE_PIXELS = 12_000_000;
/** How far a single reference's shape may stray from the requested one and still match. */
const ASPECT_TOLERANCE = 0.02;

interface PreparedReference extends ImageGenerationInput {
  dimensions: { width: number; height: number } | null;
}

function prepareReference(image: ImageGenerationInput, position: number): PreparedReference {
  const bytes = Buffer.from(image.data, "base64");
  const mediaType = sniffImageMediaType(bytes);
  if (!mediaType) {
    throw new ImageRequestUnsupportedError(
      `reference image ${position} is not a PNG, JPEG, GIF or WebP image`,
    );
  }
  const dimensions = readImageDimensions(bytes, mediaType);
  if (dimensions && dimensions.width * dimensions.height > MAX_REFERENCE_PIXELS) {
    throw new ImageRequestUnsupportedError(
      `reference image ${position} is too large to process (${dimensions.width}×${dimensions.height} pixels)`,
    );
  }
  const passesAsIs =
    bytes.length <= REFERENCE_BUDGET.maxBytes &&
    (mediaType === "image/png" || mediaType === "image/jpeg");
  if (passesAsIs) return { data: image.data, mediaType, dimensions };
  try {
    const shaped = reencodeWithinBudget(bytes, mediaType, REFERENCE_BUDGET);
    return { data: shaped.buffer.toString("base64"), mediaType: shaped.mediaType, dimensions };
  } catch (error) {
    if (!(error instanceof ImageUnsendableError)) throw error;
    throw new ImageRequestUnsupportedError(
      `reference image ${position} could not be prepared for Grok: ${error.message}`,
    );
  }
}

function sameAspect(
  reference: { width: number; height: number },
  size: { width: number; height: number },
): boolean {
  const wanted = size.width / size.height;
  return Math.abs(reference.width / reference.height - wanted) / wanted <= ASPECT_TOLERANCE;
}

// One reference is edited at its own aspect ratio; the wire has no field to change it.
function assertSingleReferenceShape(reference: PreparedReference, size: ImageSize): void {
  if (reference.dimensions && sameAspect(reference.dimensions, imageSizePixels(size))) return;
  const shape = reference.dimensions
    ? ` (${reference.dimensions.width}x${reference.dimensions.height})`
    : "";
  throw new ImageRequestUnsupportedError(
    `Grok keeps the aspect ratio of a single reference image${shape}, so it cannot draw ${size} from it. Omit \`size\` to keep the reference's shape, or pass two or more references to choose the aspect ratio.`,
  );
}

function requestBody(
  req: ImageGenerationRequest,
  references: PreparedReference[],
): Record<string, unknown> {
  const ratio = imageSizeAspectRatio(req.size ?? DEFAULT_IMAGE_SIZE);
  const body: Record<string, unknown> = {
    model: IMAGE_MODEL,
    prompt: req.prompt,
    n: 1,
    resolution: "1k",
    response_format: "b64_json",
  };
  if (references.length === 0) {
    body.aspect_ratio = ratio;
    return body;
  }
  const urls = references.map((image) => ({
    url: `data:${image.mediaType};base64,${image.data}`,
  }));
  if (urls.length === 1) {
    body.image = urls[0];
    return body;
  }
  body.images = urls;
  body.aspect_ratio = ratio;
  return body;
}

function requestHeaders(
  accessToken: string,
  sessionId: string | undefined,
): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": `xai-grok-build/${GROK_CLIENT_VERSION}`,
    "Content-Type": "application/json",
    Accept: "application/json",
    "x-grok-client-version": GROK_CLIENT_VERSION,
    "x-grok-client-identifier": GROK_CLIENT_IDENTIFIER,
    ...(sessionId ? { "x-grok-session-id": sessionId } : {}),
  };
}

export async function generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
  const images = req.images ?? [];
  if (images.length > MAX_REFERENCES) {
    throw new ImageRequestUnsupportedError(
      `Grok image generation supports at most ${MAX_REFERENCES} image references`,
    );
  }
  const references = images.map((image, index) => prepareReference(image, index + 1));
  const [onlyReference] = references;
  if (references.length === 1 && onlyReference && req.size) {
    assertSingleReferenceShape(onlyReference, req.size);
  }
  const operation = references.length > 0 ? "edits" : "generations";
  const body = JSON.stringify(requestBody(req, references));
  const signal = req.abortSignal;

  const signIn = resolveSessionSignIn(req.context, "xai");
  const send = (accessToken: string): Promise<Response> => {
    signal?.throwIfAborted();
    return fetch(`${IMAGES_BASE_URL.replace(/\/$/, "")}/${operation}`, {
      ...signInConnectionInit("xai", signIn),
      method: "POST",
      headers: requestHeaders(accessToken, req.context?.sessionId),
      body,
      ...(signal ? { signal } : {}),
    });
  };

  const tokens = await currentTokens(signIn);
  let resp = await send(tokens.accessToken);
  if (resp.status === 401) {
    // Reload first — another flow may have already refreshed; only hit the
    // OAuth endpoint when the stored token is the one the server rejected.
    signal?.throwIfAborted();
    let newTokens = await currentTokens(signIn).catch(() => null);
    if (!newTokens || newTokens.accessToken === tokens.accessToken) {
      newTokens = await forceRefreshTokens(tokens, signIn).catch(() => null);
    }
    if (newTokens && newTokens.accessToken !== tokens.accessToken) {
      resp = await send(newTokens.accessToken);
    }
  }

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new ProviderHttpError({
      provider: `xai /images/${operation}`,
      status: resp.status,
      body: text,
      headers: resp.headers,
    });
  }

  let payload: unknown;
  try {
    payload = await resp.json();
  } catch (error) {
    signal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to decode xai image ${operation} response: ${message}`);
  }
  const first = isRecord(payload) && Array.isArray(payload.data) ? payload.data[0] : undefined;
  const base64 = isRecord(first) ? first.b64_json : undefined;
  if (typeof base64 !== "string" || base64.length === 0) {
    throw new Error(`xai image ${operation} response contained no image`);
  }
  return { base64, mediaType: "image/jpeg", model: IMAGE_MODEL, callId: crypto.randomUUID() };
}
