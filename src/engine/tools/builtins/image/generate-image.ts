import { Buffer } from "node:buffer";
import { mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { signInOverrideRef } from "@/engine/accounts/session-sign-in.ts";
import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { parseWireError } from "@/engine/providers/_shared/error-wire.ts";
import { resolveProviderError } from "@/engine/providers/_shared/provider-error.ts";
import {
  generateImageWithProvider,
  generatorDrawsTransparency,
  hasImageGeneratorSignIn,
  IMAGE_SIZE_VALUES,
  ImageGenerationCancelledError,
  type ImageGenerationInput,
  ImageGenerationRefusedError,
  type ImageGenerationResult,
  ImageGenerationTimeoutError,
  ImageRequestUnsupportedError,
  type ImageSize,
  imageGeneratorEntitlementHint,
  imageGeneratorLabel,
  imageGeneratorSizes,
  isImageSize,
  resolveImageGeneratorTarget,
} from "@/engine/providers/image-generation.ts";
import { loadImageFromDisk } from "@/engine/tools/builtins/image/parse-image.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import GenerateImageSchema from "@/harness/tools/GenerateImage/tool.json" with { type: "json" };
import { loadConfig } from "@/kernel/config/config.ts";
import { expandHome, imageCacheRoot } from "@/kernel/std/fs/paths.ts";
import {
  pngHasTransparency,
  readImageDimensions,
  sniffImageMediaType,
} from "@/kernel/std/image-resize.ts";
import { formatImageRef } from "@/kernel/std/paste/ref.ts";
import { getActivePasteStore } from "@/kernel/std/paste/registry.ts";
import { capitalize } from "@/kernel/std/text/text.ts";
import {
  AccountSuspendedError,
  ProviderHttpError,
  type RequestFailure,
} from "@/kernel/std/types/error-meta.ts";
import type { ImageMediaType } from "@/kernel/std/types/image.ts";
import {
  type ContentBlock,
  type GeneratedImageMeta,
  type ImageGenerationFailureMeta,
  type Message,
  type ToolCall,
  type ToolResult,
  toolResultText,
} from "@/kernel/std/types/message.ts";
import type { ImageGeneratorProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const MAX_REFERENCES = 5;
/** The line a generated image's result names its file on, read back to reuse the image. */
const SAVED_PATH_LINE = /^Saved to (.+)$/m;
/** Response headers that carry the generator's id for a request. */
const REQUEST_ID_HEADERS = ["x-codex-imagegen-request-id", "x-request-id"] as const;

interface Input {
  prompt?: unknown;
  size?: unknown;
  transparent?: unknown;
  referenced_image_paths?: unknown;
  num_last_images_to_include?: unknown;
}

function err(toolUseId: string, msg: string): ToolResult {
  return { tool_use_id: toolUseId, content: msg, is_error: true };
}

function flattenPromptHead(prompt: string, max: number): string {
  const lines = prompt
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const primary = lines.find((l) => /^primary request[:\s]/i.test(l));
  const head = primary
    ? primary.replace(/^primary request[:\s]+/i, "")
    : (lines[0] ?? prompt.trim());
  const arr = [...head];
  return arr.length <= max ? head : `${arr.slice(0, Math.max(0, max - 1)).join("")}…`;
}

function imageExtension(mediaType: ImageMediaType): string {
  if (mediaType === "image/jpeg") return "jpg";
  return mediaType.slice("image/".length);
}

function persistImage(bytes: Buffer, mediaType: ImageMediaType, callId: string): string {
  const root = imageCacheRoot();
  mkdirSync(root, { recursive: true });
  const filename = `gen-${Date.now()}-${sanitize(callId)}.${imageExtension(mediaType)}`;
  const path = join(root, filename);
  writeFileSync(path, bytes);
  return path;
}

function sanitize(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned.slice(0, 32) : "image";
}

/** The size the call asked for, refused when it is not one the generator draws. */
function requestedSize(
  raw: unknown,
  generator: ImageGeneratorProviderId,
): { size?: ImageSize } | { error: string } {
  if (raw === undefined) return {};
  if (isImageSize(raw)) return { size: raw };
  const shown = typeof raw === "string" ? `\`${raw}\`` : "that value";
  return {
    error: `${shown} is not a size ${imageGeneratorLabel(generator)} can produce. Pass one of ${IMAGE_SIZE_VALUES.join(", ")}: ${imageGeneratorSizes(generator)}. No image was cropped or resized to fake another size.`,
  };
}

function savedImagePath(resultText: string): string | null {
  // Earlier results were the bare saved path, written from the home folder.
  const named = resultText.match(SAVED_PATH_LINE)?.[1] ?? resultText;
  const path = expandHome(named.trim());
  return isAbsolute(path) && !path.includes("\n") ? path : null;
}

function generatedImageCalls(messages: readonly Message[]): Set<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === "tool_use" && block.name === GenerateImageSchema.name) ids.add(block.id);
    }
  }
  return ids;
}

/** The images one block of the conversation holds, newest first. */
function* blockImagesNewestFirst(
  block: ContentBlock,
  generatedCalls: ReadonlySet<string>,
): Generator<ImageGenerationInput> {
  if (block.type === "image") {
    yield { data: block.source.data, mediaType: block.source.media_type };
    return;
  }
  if (block.type !== "tool_result") return;
  if (Array.isArray(block.content)) {
    for (const nested of [...block.content].reverse()) {
      if (nested.type === "image") {
        yield { data: nested.source.data, mediaType: nested.source.media_type };
      }
    }
  }
  if (block.is_error === true || !generatedCalls.has(block.tool_use_id)) return;
  const path = savedImagePath(toolResultText(block.content));
  const loaded = path ? loadImageFromDisk(path) : null;
  if (loaded && typeof loaded !== "string") yield loaded;
}

/**
 * The conversation's own images, newest first: what was pasted, what tools
 * returned, and what GenerateImage saved. Only the conversation that is asking
 * is read, so another session's or another agent's images never qualify.
 */
function* conversationImagesNewestFirst(
  messages: readonly Message[],
): Generator<ImageGenerationInput> {
  const generatedCalls = generatedImageCalls(messages);
  for (const message of [...messages].reverse()) {
    for (const block of [...message.content].reverse()) {
      yield* blockImagesNewestFirst(block, generatedCalls);
    }
  }
}

function recentConversationImages(
  messages: readonly Message[],
  count: number,
): { images: ImageGenerationInput[] } | { error: string } {
  const newestFirst: ImageGenerationInput[] = [];
  for (const image of conversationImagesNewestFirst(messages)) {
    newestFirst.push(image);
    if (newestFirst.length === count) break;
  }
  if (newestFirst.length !== count) {
    return {
      error: `requested the last ${count} conversation images, but only ${newestFirst.length} were available`,
    };
  }
  return { images: newestFirst.reverse() };
}

function inputImages(
  args: Input,
  ctx: RequestContext,
): { images: ImageGenerationInput[] } | { error: string } {
  const rawPaths = args.referenced_image_paths;
  if (rawPaths !== undefined && !Array.isArray(rawPaths)) {
    return { error: "`referenced_image_paths` must be an array" };
  }
  const paths = (rawPaths ?? []) as unknown[];
  if (paths.length > MAX_REFERENCES) {
    return { error: `\`referenced_image_paths\` must contain at most ${MAX_REFERENCES} paths` };
  }
  if (paths.some((path) => typeof path !== "string")) {
    return { error: "`referenced_image_paths` must contain only absolute paths" };
  }

  const rawCount = args.num_last_images_to_include;
  if (
    rawCount !== undefined &&
    (!Number.isInteger(rawCount) || Number(rawCount) < 1 || Number(rawCount) > MAX_REFERENCES)
  ) {
    return { error: `\`num_last_images_to_include\` must be between 1 and ${MAX_REFERENCES}` };
  }
  if (paths.length > 0 && rawCount !== undefined) {
    return {
      error: "provide only one of `referenced_image_paths` or `num_last_images_to_include`",
    };
  }

  if (paths.length > 0) {
    const images: ImageGenerationInput[] = [];
    for (const path of paths as string[]) {
      const loaded = loadImageFromDisk(path);
      if (typeof loaded === "string") {
        return { error: `unable to process referenced image at \`${path}\`: ${loaded}` };
      }
      images.push(loaded);
    }
    return { images };
  }

  if (rawCount !== undefined) {
    return recentConversationImages(ctx.parentMessages ?? [], Number(rawCount));
  }

  return { images: [] };
}

const FAILURE_SUMMARIES: Record<RequestFailure, string> = {
  rate_limited: "is rate limiting image requests",
  usage_limit: "image usage limit is reached",
  billing: "account is out of credits",
  transient: "had a temporary failure",
  unclassified: "could not generate the image",
  rejected: "refused this request",
  auth: "did not accept the stored credentials",
  verification: "account must be verified before it generates images",
  model_unavailable: "image model is not available to this account",
  context_full: "refused the request as too large",
};

function requestIdFrom(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const name of REQUEST_ID_HEADERS) {
    if (headers[name]) return headers[name];
  }
  return undefined;
}

function failureResult(
  toolUseId: string,
  content: string,
  meta: ImageGenerationFailureMeta,
): ToolResult {
  return { tool_use_id: toolUseId, content, is_error: true, meta };
}

/**
 * What a failed generation means, judged under the selected generator's
 * provider rather than the provider running the turn.
 */
function generationFailure(
  toolUseId: string,
  generator: ImageGeneratorProviderId,
  error: unknown,
): ToolResult {
  const label = imageGeneratorLabel(generator);
  if (error instanceof ImageRequestUnsupportedError) return err(toolUseId, error.message);
  if (error instanceof ImageGenerationCancelledError) {
    return failureResult(
      toolUseId,
      "image generation cancelled by the user. Do not retry automatically.",
      { kind: "image_generation_failure", generator, failure: "cancelled", retryable: false },
    );
  }
  if (error instanceof ImageGenerationTimeoutError) {
    return failureResult(
      toolUseId,
      `image generation timed out: ${error.message}. The request was ended by the deadline, not cancelled. Retry at most once; a simpler prompt can finish sooner.`,
      { kind: "image_generation_failure", generator, failure: "timed_out", retryable: true },
    );
  }
  if (error instanceof ImageGenerationRefusedError) {
    return failureResult(
      toolUseId,
      `image generation failed — ${label} refused this request (${error.reason}): ${error.message} Change the request instead of retrying it.`,
      { kind: "image_generation_failure", generator, failure: "rejected", retryable: false },
    );
  }
  const http = error instanceof ProviderHttpError ? error : undefined;
  const resolved = resolveProviderError({
    provider: generator,
    error,
    ...(http ? { status: http.status, body: http.body, headers: http.headers } : {}),
  });
  const wire = http ? parseWireError(http.body) : undefined;
  const code = wire ? wire.reason || wire.code || wire.type : "";
  if (error instanceof AccountSuspendedError) {
    return {
      ...failureResult(toolUseId, resolved.detail, {
        kind: "image_generation_failure",
        generator,
        failure: "auth",
        retryable: false,
        status: error.status,
        code,
      }),
      stopsTurn: true,
    };
  }
  const requestId = requestIdFrom(http?.headers);
  const guidance = failureGuidance(generator, resolved.failure, resolved.retryable);
  return failureResult(
    toolUseId,
    `image generation failed — ${label} ${FAILURE_SUMMARIES[resolved.failure]}: ${sentence(resolved.detail, requestId)} ${guidance}`,
    {
      kind: "image_generation_failure",
      generator,
      failure: resolved.failure,
      retryable: resolved.retryable,
      ...(resolved.status !== undefined ? { status: resolved.status } : {}),
      ...(code ? { code } : {}),
      ...(typeof resolved.quotaResetEpochMs === "number"
        ? { resetEpochMs: resolved.quotaResetEpochMs }
        : {}),
      ...(wire?.verificationUrl ? { verificationUrl: wire.verificationUrl } : {}),
      ...(requestId ? { requestId } : {}),
    },
  );
}

/** The provider's detail as one sentence, naming the request it answered when known. */
function sentence(detail: string, requestId: string | undefined): string {
  const text = detail.trim().replace(/[.\s]+$/, "");
  return requestId ? `${text} (request ${requestId}).` : `${text}.`;
}

function failureGuidance(
  generator: ImageGeneratorProviderId,
  failure: RequestFailure,
  retryable: boolean,
): string {
  const hint = imageGeneratorEntitlementHint(generator, failure);
  const parts = [
    failure === "auth" ? `${capitalize(signInGuidance(generator))}.` : "",
    hint ?? "",
    retryable ? "A single retry may succeed." : "Do not retry automatically.",
  ];
  return parts.filter((part) => part.length > 0).join(" ");
}

function shapeDescription(meta: GeneratedImageMeta): string {
  const format = meta.mediaType.slice("image/".length).toUpperCase();
  const pixels = meta.width && meta.height ? `${meta.width}x${meta.height} ` : "";
  const background = meta.transparent ? ", transparent background" : "";
  return `${pixels}${format}${background}`;
}

function successText(meta: GeneratedImageMeta, transparencyRequested: boolean): string {
  const subject = meta.imageRef !== undefined ? formatImageRef(meta.imageRef) : "an image";
  const generator = imageGeneratorLabel(meta.generator);
  const lines = [
    `Generated ${subject} with ${generator} (${meta.model}): ${shapeDescription(meta)}.`,
  ];
  if (transparencyRequested && !meta.transparent) {
    lines.push("Transparency was not confirmed. Do not retry automatically.");
  }
  lines.push(`Saved to ${meta.path}`);
  return lines.join("\n");
}

function savedResult(
  call: ToolCall,
  generator: ImageGeneratorProviderId,
  result: ImageGenerationResult,
  transparencyRequested: boolean,
): ToolResult {
  const bytes = Buffer.from(result.base64, "base64");
  const mediaType = sniffImageMediaType(bytes) ?? result.mediaType;
  let path: string;
  try {
    path = persistImage(bytes, mediaType, result.callId);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return err(call.id, `could not save generated image: ${msg}`);
  }
  const anchor = getActivePasteStore()?.add({
    type: "image",
    content: result.base64,
    mediaType,
    sourcePath: path,
  });
  const dimensions = readImageDimensions(bytes, mediaType);
  const meta: GeneratedImageMeta = {
    kind: "generated_image",
    path,
    mediaType,
    ...(dimensions ? { width: dimensions.width, height: dimensions.height } : {}),
    generator,
    model: result.model,
    transparent:
      transparencyRequested && mediaType === "image/png" && pngHasTransparency(bytes) === true,
    ...(anchor ? { imageRef: anchor.id } : {}),
    ...(result.requestId ? { requestId: result.requestId } : {}),
    ...(result.generationId ? { generationId: result.generationId } : {}),
  };
  return { tool_use_id: call.id, content: successText(meta, transparencyRequested), meta };
}

export const GenerateImage: ToolHandler = {
  schema: GenerateImageSchema,
  render: {
    summarizeArgs(input) {
      const obj = (input ?? {}) as Record<string, unknown>;
      const prompt = typeof obj.prompt === "string" ? obj.prompt : "";
      const size = typeof obj.size === "string" ? obj.size : "";
      const transparent = obj.transparent === true;
      const head = flattenPromptHead(prompt, 80);
      const tags = [transparent ? "transparent" : "", size].filter((t) => t.length > 0);
      return tags.length > 0 ? `${head} · ${tags.join(" · ")}` : head;
    },
  },
  async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
    const args = (call.input ?? {}) as Input;
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (prompt.length < 3) {
      return err(call.id, "missing or too-short `prompt`");
    }

    const cfg = await loadConfig();
    const target = resolveImageGeneratorTarget(cfg, ctx.provider, ctx.sessionId);
    if (!target) {
      return err(
        call.id,
        "image generation is disabled. Open /config and choose an image generator.",
      );
    }
    const generator = target.provider;
    if (!hasImageGeneratorSignIn(generator, ctx.sessionId, target.signInId)) {
      return err(
        call.id,
        `image generation requires ${imageGeneratorLabel(generator)} credentials. ${capitalize(signInGuidance(generator))}.`,
      );
    }
    const sized = requestedSize(args.size, generator);
    if ("error" in sized) return err(call.id, sized.error);
    const transparent = args.transparent === true;
    if (transparent && !generatorDrawsTransparency(generator)) {
      return err(
        call.id,
        `transparent backgrounds need the Codex generator or Gemini with Nano Banana 3. ${imageGeneratorLabel(generator)} does not support \`transparent\`.`,
      );
    }

    const resolvedImages = inputImages(args, ctx);
    if ("error" in resolvedImages) return err(call.id, resolvedImages.error);

    let result: ImageGenerationResult;
    try {
      result = await generateImageWithProvider(generator, {
        prompt,
        ...sized,
        ...(transparent ? { transparent: true } : {}),
        images: resolvedImages.images,
        ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
        context:
          target.signInId !== undefined
            ? { ...ctx, ...signInOverrideRef(generator, target.signInId) }
            : ctx,
      });
    } catch (e) {
      return generationFailure(call.id, generator, e);
    }
    return savedResult(call, generator, result, transparent);
  },
};
