import { sessionHasCredential, signInOverrideRef } from "@/engine/accounts/session-sign-in.ts";
import { providerJobFor, providerJobTargetFor } from "@/engine/model/jobs/resolve.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import type { RequestFailure } from "@/kernel/std/types/error-meta.ts";
import type { ImageMediaType } from "@/kernel/std/types/image.ts";
import type { ImageGeneratorProviderId, ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isImageGeneratorProviderId, PROVIDER_LABELS } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { hasCredentialSync } from "@/kernel/storage/credentials.ts";

export const IMAGE_SIZE_VALUES = ["1024x1024", "1024x1536", "1536x1024"] as const;
export type ImageSize = (typeof IMAGE_SIZE_VALUES)[number];

const IMAGE_SIZE_SET: ReadonlySet<string> = new Set(IMAGE_SIZE_VALUES);

export function isImageSize(value: unknown): value is ImageSize {
  return typeof value === "string" && IMAGE_SIZE_SET.has(value);
}

/** The square a generator draws when the call names no size. */
export const DEFAULT_IMAGE_SIZE: ImageSize = "1024x1024";

export type ImageAspectRatio = "1:1" | "2:3" | "3:2";

const ASPECT_RATIOS: Record<ImageSize, ImageAspectRatio> = {
  "1024x1024": "1:1",
  "1024x1536": "2:3",
  "1536x1024": "3:2",
};

/** The aspect ratio a size stands for, for generators that take a ratio instead of pixels. */
export function imageSizeAspectRatio(size: ImageSize): ImageAspectRatio {
  return ASPECT_RATIOS[size];
}

export function imageSizePixels(size: ImageSize): { width: number; height: number } {
  const [width, height] = size.split("x").map(Number) as [number, number];
  return { width, height };
}

/** How long one generation may run before it is abandoned; a slow image is not a stalled stream. */
export const IMAGE_GENERATION_DEADLINE_MS = 300_000;

export interface ImageGenerationInput {
  data: string;
  mediaType: ImageMediaType;
}

/** The conversation asking for the image, for generators whose wire names who is asking. */
export type ImageRequestContext = Pick<
  RequestContext,
  | "sessionId"
  | "cwd"
  | "permissionMode"
  | "turnId"
  | "agentOwnerId"
  | "subagentLabel"
  | "parentThreadId"
  | "parentMessages"
>;

export interface ImageGenerationRequest {
  prompt: string;
  /** Omit to use the generator's default size. */
  size?: ImageSize;
  /** Request a transparent background from the selected model. */
  transparent?: boolean;
  images?: ImageGenerationInput[];
  abortSignal?: AbortSignal;
  context?: ImageRequestContext;
}

export interface ImageGenerationResult {
  base64: string;
  mediaType: ImageMediaType;
  /** The image model that drew the picture, as the generator names it. */
  model: string;
  callId: string;
  /** The generator's id for the request, for matching a report against its logs. */
  requestId?: string;
  /** The generator's id for the image itself. */
  generationId?: string;
}

interface ImageGeneratorTraits {
  label: string;
  /** The generator accepts transparency requests, subject to its selected model. */
  transparentBackground: boolean;
  /** What each `size` becomes on this generator, as a refusal states it. */
  sizes: string;
  /**
   * Image access the login does not show: said when the provider refuses the
   * account, since nothing the CLI can read tells whether the plan includes it.
   */
  entitlement?: string;
}

/** Failures that can mean the account is not entitled to the generator's image model. */
const ENTITLEMENT_FAILURES: ReadonlySet<RequestFailure> = new Set([
  "auth",
  "billing",
  "model_unavailable",
]);

const EXACT_PIXEL_SIZES = "exactly 1024x1024, 1024x1536 or 1536x1024 pixels";

const GENERATOR_TRAITS: Record<ImageGeneratorProviderId, ImageGeneratorTraits> = {
  codex: { label: "Codex", transparentBackground: true, sizes: EXACT_PIXEL_SIZES },
  xai: {
    label: "Grok",
    transparentBackground: false,
    sizes:
      "the 1:1, 2:3 or 3:2 aspect ratio at about 1K pixels; an edit of one reference image keeps that image's aspect ratio",
  },
  antigravity: {
    label: "Gemini",
    transparentBackground: true,
    sizes: "the 1:1, 2:3 or 3:2 aspect ratio at the image model's own resolution",
  },
  minimax: {
    label: "MiniMax",
    transparentBackground: false,
    sizes: EXACT_PIXEL_SIZES,
    entitlement:
      "MiniMax image generation runs the image-01 model, which needs a MiniMax plan or balance that includes image generation; the CLI cannot see that from the API key.",
  },
  zai: {
    label: PROVIDER_LABELS.zai,
    transparentBackground: false,
    sizes: EXACT_PIXEL_SIZES,
    entitlement: `GLM-Image is billed to the ${PROVIDER_LABELS.zai} API account, which a GLM Coding Plan does not necessarily include; the CLI cannot see that from the login.`,
  },
};

export function imageGeneratorLabel(provider: ImageGeneratorProviderId): string {
  return GENERATOR_TRAITS[provider].label;
}

export function generatorDrawsTransparency(provider: ImageGeneratorProviderId): boolean {
  return GENERATOR_TRAITS[provider].transparentBackground;
}

/** What to check when the provider refuses the account for image generation, if the login cannot show it. */
export function imageGeneratorEntitlementHint(
  provider: ImageGeneratorProviderId,
  failure: RequestFailure,
): string | undefined {
  return ENTITLEMENT_FAILURES.has(failure) ? GENERATOR_TRAITS[provider].entitlement : undefined;
}

/** The sizes the generator can produce, in the words a refused request reports. */
export function imageGeneratorSizes(provider: ImageGeneratorProviderId): string {
  return `${imageGeneratorLabel(provider)} draws ${GENERATOR_TRAITS[provider].sizes}`;
}

/** The user stopped the generation. */
export class ImageGenerationCancelledError extends Error {
  constructor() {
    super("image generation cancelled by the user");
    this.name = "ImageGenerationCancelledError";
  }
}

/** The generation deadline ran out before the generator answered; nobody cancelled it. */
export class ImageGenerationTimeoutError extends Error {
  readonly deadlineMs: number;
  constructor(provider: ImageGeneratorProviderId, deadlineMs: number) {
    super(
      `${imageGeneratorLabel(provider)} returned no image within the ${Math.round(deadlineMs / 1000)}-second generation deadline`,
    );
    this.name = "ImageGenerationTimeoutError";
    this.deadlineMs = deadlineMs;
  }
}

/** The generator refused the prompt, or withheld the image it drew. */
export class ImageGenerationRefusedError extends Error {
  /** The provider's own name for the refusal, such as `IMAGE_SAFETY`. */
  readonly reason: string;
  constructor(reason: string, explanation: unknown) {
    super(
      typeof explanation === "string" && explanation.trim().length > 0
        ? explanation
        : `The service blocked this request (${reason}).`,
    );
    this.name = "ImageGenerationRefusedError";
    this.reason = reason;
  }
}

/** A request the selected generator cannot make, refused before generation. */
export class ImageRequestUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImageRequestUnsupportedError";
  }
}

export interface ImageGeneratorTarget {
  provider: ImageGeneratorProviderId;
  signInId?: string | null;
}

export function resolveImageGeneratorTarget(
  config: UserConfig,
  turnProvider: ProviderId | string,
  sessionId?: string,
): ImageGeneratorTarget | null {
  const target = providerJobTargetFor("imageGeneration", turnProvider, config, sessionId);
  if (!target || !isImageGeneratorProviderId(target.provider)) return null;
  return {
    provider: target.provider,
    ...(target.signInId !== undefined ? { signInId: target.signInId } : {}),
  };
}

export function resolveImageGeneratorProvider(
  config: UserConfig,
  turnProvider: ProviderId | string,
  sessionId?: string,
): ImageGeneratorProviderId | null {
  const provider = providerJobFor("imageGeneration", turnProvider, config, sessionId);
  return isImageGeneratorProviderId(provider) ? provider : null;
}

export function isImageGenerationAvailable(
  config: UserConfig,
  turnProvider: ProviderId,
  sessionId?: string,
): boolean {
  const target = resolveImageGeneratorTarget(config, turnProvider, sessionId);
  return hasImageGeneratorSignIn(target?.provider ?? null, sessionId, target?.signInId);
}

export function hasImageGeneratorSignIn(
  generator: ImageGeneratorProviderId | null,
  sessionId?: string,
  signInId?: string | null,
): boolean {
  return (
    generator !== null &&
    sessionHasCredential({ sessionId, ...signInOverrideRef(generator, signInId) }, generator, () =>
      hasCredentialSync(generator),
    )
  );
}

type ImageGeneratorClient = (request: ImageGenerationRequest) => Promise<ImageGenerationResult>;

async function imageGeneratorClient(
  provider: ImageGeneratorProviderId,
): Promise<ImageGeneratorClient> {
  switch (provider) {
    case "codex":
      return (await import("@/engine/providers/codex/image.ts")).generateImage;
    case "xai":
      return (await import("@/engine/providers/xai/image.ts")).generateImage;
    case "antigravity":
      return (await import("@/engine/providers/antigravity/image.ts")).generateImage;
    case "minimax":
      return (await import("@/engine/providers/minimax/image.ts")).generateImage;
    case "zai":
      return (await import("@/engine/providers/zai/image.ts")).generateImage;
  }
}

export async function generateImageWithProvider(
  provider: ImageGeneratorProviderId,
  request: ImageGenerationRequest,
): Promise<ImageGenerationResult> {
  if (request.abortSignal?.aborted) throw new ImageGenerationCancelledError();
  const generate = await imageGeneratorClient(provider);
  return withGenerationDeadline({ provider, request, generate });
}

/**
 * Runs one generation under the user's stop signal and the generation deadline.
 * Either ends the request on the wire; the error says which one did.
 */
export async function withGenerationDeadline(input: {
  provider: ImageGeneratorProviderId;
  request: ImageGenerationRequest;
  generate: ImageGeneratorClient;
  deadlineMs?: number;
}): Promise<ImageGenerationResult> {
  const { provider, request, generate } = input;
  const deadlineMs = input.deadlineMs ?? IMAGE_GENERATION_DEADLINE_MS;
  const cancel = request.abortSignal;
  if (cancel?.aborted) throw new ImageGenerationCancelledError();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  const signal = cancel ? AbortSignal.any([cancel, deadline.signal]) : deadline.signal;
  try {
    return await generate({ ...request, abortSignal: signal });
  } catch (error) {
    if (cancel?.aborted) throw new ImageGenerationCancelledError();
    if (deadline.signal.aborted) throw new ImageGenerationTimeoutError(provider, deadlineMs);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
