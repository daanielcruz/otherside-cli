import { mapGeminiFinishReason } from "@/engine/providers/_shared/gemini-wire.ts";
import {
  DEFAULT_IMAGE_SIZE,
  ImageGenerationRefusedError,
  type ImageGenerationRequest,
  type ImageGenerationResult,
  type ImageRequestContext,
  ImageRequestUnsupportedError,
  imageSizeAspectRatio,
} from "@/engine/providers/image-generation.ts";
import { loadConfig } from "@/kernel/config/config.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { ImageMediaType } from "@/kernel/std/types/image.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { currentTokens, resolveProjectId } from "./auth.ts";
import { backendHost, buildCloudCodeEnvelope, generateContentUrl } from "./fingerprint.ts";
import { type CodeAssistReply, callCodeAssist } from "./rpc.ts";
import { turnIds } from "./turn.ts";
import { refreshAntigravityQuotaWarning } from "./usage.ts";

const FETCH_AVAILABLE_MODELS_PATH = "/v1internal:fetchAvailableModels";
const MAX_REFERENCES = 3;
const TRANSPARENT_IMAGE_MODEL = "gemini-nano-banana-3";
const TRANSPARENT_BACKGROUND_REQUEST =
  /\b(?:transparent\s+(?:background|png)|background[:\s]+(?:is\s+)?transparent|fundo\s+transparente|png\s+(?:transparente|with\s+transparency))\b/i;
const IMAGE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
/** Block reasons that name no block: the prompt went through. */
const UNSPECIFIED_BLOCK_REASONS: ReadonlySet<string> = new Set([
  "BLOCK_REASON_UNSPECIFIED",
  "BLOCKED_REASON_UNSPECIFIED",
]);

async function postJson(
  url: string,
  body: Record<string, unknown>,
  accessToken: string,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const resp: CodeAssistReply = await callCodeAssist({
    url,
    accessToken,
    body,
    ...(signal ? { signal } : {}),
  });
  if (!resp.ok) {
    throw new ProviderHttpError({
      provider: "antigravity image generation",
      status: resp.status,
      body: resp.text,
      headers: Object.fromEntries(resp.headers),
    });
  }
  try {
    return JSON.parse(resp.text);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to decode antigravity image response: ${message}`);
  }
}

function imageModelId(value: unknown): string {
  const root = isRecord(value) ? value : null;
  const ids =
    root && Array.isArray(root.imageGenerationModelIds) ? root.imageGenerationModelIds : [];
  const model = ids.find((id): id is string => typeof id === "string" && id.trim().length > 0);
  if (!model) throw new Error("no Gemini image generation models are available for this account");
  return model;
}

function imagePrompt(req: ImageGenerationRequest, model: string): string {
  if (req.transparent !== true) return req.prompt;
  if (model !== TRANSPARENT_IMAGE_MODEL) {
    throw new ImageRequestUnsupportedError(
      `Gemini selected ${model}. Transparent backgrounds require ${TRANSPARENT_IMAGE_MODEL}. No image was generated.`,
    );
  }
  if (TRANSPARENT_BACKGROUND_REQUEST.test(req.prompt)) return req.prompt;
  return `${req.prompt}\nReturn a PNG with a transparent background.`;
}

function inlineImage(candidate: Record<string, unknown>): {
  base64: string;
  mediaType: ImageMediaType;
} | null {
  const content = isRecord(candidate.content) ? candidate.content : null;
  const parts = content && Array.isArray(content.parts) ? content.parts : [];
  for (const partValue of parts) {
    const part = isRecord(partValue) ? partValue : null;
    const inlineData = part && isRecord(part.inlineData) ? part.inlineData : null;
    const mediaType = inlineData?.mimeType;
    const base64 = inlineData?.data;
    if (
      typeof mediaType === "string" &&
      IMAGE_MEDIA_TYPES.has(mediaType) &&
      typeof base64 === "string" &&
      base64.length > 0
    ) {
      return { base64, mediaType: mediaType as ImageMediaType };
    }
  }
  return null;
}

/**
 * The first image the response carries. A blocked prompt or a candidate the
 * service withheld is a refusal even when bytes came along; a candidate that
 * simply ended without an image is a generation that produced nothing.
 */
function generatedImage(value: unknown): {
  base64: string;
  mediaType: ImageMediaType;
  modelVersion?: string;
} {
  const root = isRecord(value) ? value : null;
  const response = root && isRecord(root.response) ? root.response : null;
  const feedback = response && isRecord(response.promptFeedback) ? response.promptFeedback : null;
  const blockReason = feedback?.blockReason;
  if (
    typeof blockReason === "string" &&
    blockReason.length > 0 &&
    !UNSPECIFIED_BLOCK_REASONS.has(blockReason)
  ) {
    throw new ImageGenerationRefusedError(blockReason, feedback?.blockReasonMessage);
  }
  const modelVersion =
    response && typeof response.modelVersion === "string" && response.modelVersion
      ? response.modelVersion
      : undefined;
  const candidates = response && Array.isArray(response.candidates) ? response.candidates : [];
  const endings: string[] = [];
  for (const candidateValue of candidates) {
    const candidate = isRecord(candidateValue) ? candidateValue : null;
    if (!candidate) continue;
    const finishReason = typeof candidate.finishReason === "string" ? candidate.finishReason : "";
    if (finishReason && mapGeminiFinishReason(finishReason, false) === "refusal") {
      throw new ImageGenerationRefusedError(finishReason, candidate.finishMessage);
    }
    const image = inlineImage(candidate);
    if (image) return modelVersion ? { ...image, modelVersion } : image;
    if (finishReason) endings.push(candidateEnding(finishReason, candidate.finishMessage));
  }
  const ending = endings.length > 0 ? ` (${endings.join("; ")})` : "";
  throw new Error(`Gemini image generation response contained no supported image${ending}`);
}

function candidateEnding(finishReason: string, finishMessage: unknown): string {
  return typeof finishMessage === "string" && finishMessage.trim().length > 0
    ? `${finishReason}: ${finishMessage.trim()}`
    : finishReason;
}

/** The trajectory step a request lands on: every user input, model reply and tool result is one. */
function conversationSteps(messages: readonly Message[] | undefined): number {
  let steps = 0;
  for (const message of messages ?? []) {
    const results = message.content.filter((block) => block.type === "tool_result").length;
    steps += results > 0 ? results : 1;
  }
  return steps;
}

/**
 * Ties the request to the conversation's trajectory and step when one asked for it;
 * a call from outside a conversation carries a fresh id instead.
 */
function imageRequestId(context: ImageRequestContext | undefined): string {
  if (!context) return `image_gen/${crypto.randomUUID()}`;
  const { trajectoryId } = turnIds(context.sessionId, context.agentOwnerId);
  return `image_gen/${Date.now()}/${trajectoryId}/${conversationSteps(context.parentMessages)}`;
}

export async function generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
  const images = req.images ?? [];
  if (images.length > MAX_REFERENCES) {
    throw new ImageRequestUnsupportedError(
      `Gemini image generation supports at most ${MAX_REFERENCES} image references`,
    );
  }
  req.abortSignal?.throwIfAborted();
  const tokens = await currentTokens();
  const project = await resolveProjectId(tokens, undefined, req.abortSignal);
  const catalog = await postJson(
    `${backendHost()}${FETCH_AVAILABLE_MODELS_PATH}`,
    { project },
    tokens.accessToken,
    req.abortSignal,
  );
  const model = imageModelId(catalog);
  const parts: Record<string, unknown>[] = [{ text: imagePrompt(req, model) }];
  for (const image of images) {
    parts.push({ inlineData: { mimeType: image.mediaType, data: image.data } });
  }
  const config = await loadConfig();
  const envelope = buildCloudCodeEnvelope({
    model,
    project,
    requestId: imageRequestId(req.context),
    requestType: "image_gen",
    request: {
      contents: [{ role: "user", parts }],
      generationConfig: {
        candidateCount: 1,
        imageConfig: { aspectRatio: imageSizeAspectRatio(req.size ?? DEFAULT_IMAGE_SIZE) },
      },
    },
    googleOneAi: config.antigravityGoogleOneAi === true,
  });
  const payload = await postJson(
    generateContentUrl(),
    envelope,
    tokens.accessToken,
    req.abortSignal,
  );
  const result = generatedImage(payload);
  void refreshAntigravityQuotaWarning().catch(() => {});
  return {
    base64: result.base64,
    mediaType: result.mediaType,
    model: result.modelVersion ?? model,
    callId: crypto.randomUUID(),
  };
}
