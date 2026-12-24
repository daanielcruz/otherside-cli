import { resolveSessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import {
  detectQuotaExhaustion,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import type {
  ImageGenerationRequest,
  ImageGenerationResult,
  ImageRequestContext,
} from "@/engine/providers/image-generation.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { chatgptTokens, installationIdOf } from "./auth.ts";
import { buildHeaders, CHATGPT_BASE_URL } from "./fingerprint.ts";
import { buildCodexRequestMetadata, requestIdentityForContext } from "./metadata.ts";
import { getSessionState } from "./transport/state.ts";

const IMAGE_MODEL = "gpt-image-2";
/** Names the turn an image request belongs to, beside the turn metadata it shares with chat. */
const IMAGE_TURN_HEADER = "x-codex-image-turn-id";
/** The image service's own id for a request, sent back on success and failure alike. */
const IMAGEGEN_REQUEST_ID_HEADER = "x-codex-imagegen-request-id";

type MetadataContext = Pick<
  ImageRequestContext,
  "cwd" | "permissionMode" | "turnId" | "agentOwnerId" | "subagentLabel" | "parentThreadId"
>;

/** The conversation the image belongs to; a call from nowhere gets one of its own. */
function conversationIdentity(context: ImageRequestContext | undefined): {
  metadataContext: MetadataContext;
  conversationId: string;
  threadId: string;
  windowGeneration: number;
} {
  if (!context) {
    const id = crypto.randomUUID();
    return {
      metadataContext: { cwd: process.cwd(), permissionMode: "default" },
      conversationId: id,
      threadId: id,
      windowGeneration: 0,
    };
  }
  const session = getSessionState(context.sessionId);
  return {
    metadataContext: context,
    conversationId: session.conversationId,
    threadId: session.threadId,
    windowGeneration: session.windowGeneration,
  };
}

function requestBody(req: ImageGenerationRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    prompt: req.prompt,
    background: req.transparent === true ? "transparent" : "opaque",
    model: IMAGE_MODEL,
    quality: "auto",
    size: req.size ?? "auto",
  };
  const images = req.images ?? [];
  if (images.length > 0) {
    body.images = images.map((image) => ({
      image_url: `data:${image.mediaType};base64,${image.data}`,
    }));
  }
  return body;
}

export async function generateImage(req: ImageGenerationRequest): Promise<ImageGenerationResult> {
  const signIn = resolveSessionSignIn(req.context, "codex");
  const tokens = await chatgptTokens("Codex image generation", signIn);
  const installationId = await installationIdOf(signIn);
  const identity = conversationIdentity(req.context);
  const requestMetadata = buildCodexRequestMetadata({
    ctx: identity.metadataContext,
    installationId,
    mainSessionId: identity.conversationId,
    mainThreadId: identity.threadId,
    windowGeneration: identity.windowGeneration,
    requestKind: "turn",
  });

  const headers = buildHeaders({
    bearer: `Bearer ${tokens.accessToken}`,
    accountId: tokens.accountId,
    requestMetadata,
    transport: "http",
  });
  headers.Accept = "application/json";
  headers[IMAGE_TURN_HEADER] = requestIdentityForContext(identity.metadataContext).turnId;

  const operation = (req.images ?? []).length > 0 ? "edits" : "generations";
  req.abortSignal?.throwIfAborted();
  const resp = await fetch(`${CHATGPT_BASE_URL}/images/${operation}`, {
    ...signInConnectionInit("codex", signIn),
    method: "POST",
    headers,
    body: JSON.stringify(requestBody(req)),
    ...(req.abortSignal ? { signal: req.abortSignal } : {}),
  });

  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    const retryAfterHeader = resp.headers.get("retry-after");
    const quota = detectQuotaExhaustion({
      provider: "codex",
      status: resp.status,
      headers: resp.headers,
      body: text,
      retryAfterMs: parseRetryAfterHeader(retryAfterHeader),
    });
    throw new ProviderHttpError({
      provider: `codex /images/${operation}`,
      status: resp.status,
      body: text,
      headers: resp.headers,
      quotaExhausted: quota.quotaExhausted,
      quotaResetEpochMs: quota.resetEpochMs,
    });
  }

  let payload: unknown;
  try {
    payload = await resp.json();
  } catch (error) {
    req.abortSignal?.throwIfAborted();
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to decode codex image ${operation} response: ${message}`);
  }
  const response = isRecord(payload) ? payload : null;
  const first = Array.isArray(response?.data) ? response.data[0] : undefined;
  const base64 = isRecord(first) ? first.b64_json : undefined;
  if (typeof base64 !== "string" || base64.length === 0) {
    throw new Error(`codex image ${operation} response contained no image`);
  }
  const generationId = isRecord(first) ? first.generation_id : undefined;
  const requestId = resp.headers.get(IMAGEGEN_REQUEST_ID_HEADER);

  return {
    base64,
    mediaType: "image/png",
    model:
      typeof response?.model === "string" && response.model.trim() ? response.model : IMAGE_MODEL,
    callId: crypto.randomUUID(),
    ...(requestId ? { requestId } : {}),
    ...(typeof generationId === "string" && generationId ? { generationId } : {}),
  };
}
