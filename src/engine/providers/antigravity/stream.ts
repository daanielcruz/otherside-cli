import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { checkAccountAccess, stopOnSuspension } from "@/engine/providers/antigravity/access.ts";
import {
  authorizationHeader,
  currentTokens,
  resolveProjectId,
} from "@/engine/providers/antigravity/auth.ts";
import {
  buildCloudCodeEnvelope,
  buildInferenceHeaders,
  buildRequestId,
  streamGenerateContentUrl,
} from "@/engine/providers/antigravity/fingerprint.ts";
import { resolveAntigravityModel } from "@/engine/providers/antigravity/models.ts";
import { CODE_ASSIST_CONNECTIONS } from "@/engine/providers/antigravity/rpc.ts";
import { startRequestTiming } from "@/engine/providers/antigravity/timing-diagnostics.ts";
import {
  lastStepIndex,
  noteRefusedAttempt,
  refusedAttempts,
  turnIds,
  withRefusedAttemptSteps,
} from "@/engine/providers/antigravity/turn.ts";
import { encodeRequestBody } from "@/engine/providers/antigravity/wire-json.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import { reportAttemptProgress } from "@/engine/transport/_infra/classify/waiting.ts";
import {
  collectErrorBody,
  type Http1Response,
  sendChunkedRequest,
} from "@/engine/transport/http1-socket.ts";
import { loadConfig } from "@/kernel/config/config.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

function isRequestBody(body: unknown): body is Record<string, unknown> {
  return Boolean(body) && typeof body === "object" && !Array.isArray(body);
}

function headerLinesFrom(headers: Record<string, string>): string[] {
  return Object.entries(headers).map(([name, value]) => `${name}: ${value}`);
}

/** Throws the error a response's status stands for; a 2xx passes. */
export async function rejectStatus(
  res: Http1Response,
  account: string | null = null,
): Promise<void> {
  if (res.status >= 200 && res.status < 300) return;
  const text = await collectErrorBody(res.body).catch(() => "");
  stopOnSuspension(account, res.status, text);
  if (res.status === 401) {
    throw new Error(
      `HTTP 401 from antigravity: ${truncateEllipsis(text, 300)} — ${signInGuidance("antigravity")}`,
    );
  }
  throw new ProviderHttpError({
    provider: "antigravity",
    status: res.status,
    body: text,
    retryAfterHeader: res.headers.get("retry-after") ?? null,
  });
}

export const antigravityStream: StreamFn = async function* antigravityStreamFn(
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  signal.throwIfAborted();
  const tokens = await currentTokens();
  const project = await resolveProjectId(tokens, undefined, signal);
  signal.throwIfAborted();
  const bearer = await authorizationHeader(tokens);
  const config = await loadConfig();

  const ids = turnIds(ctx.sessionId, ctx.agentOwnerId);
  const request = withRefusedAttemptSteps(isRequestBody(body) ? body : {}, ids.trajectoryId);
  const envelope = buildCloudCodeEnvelope({
    model: resolveAntigravityModel(ctx.model, ctx.effort).wireModel,
    project,
    requestId: buildRequestId({
      conversationId: ids.conversationId,
      trajectoryId: ids.trajectoryId,
      turn: lastStepIndex(request) + refusedAttempts(ids.trajectoryId) + 1,
    }),
    request,
    googleOneAi: config.antigravityGoogleOneAi === true,
  });

  signal.throwIfAborted();
  const account = checkAccountAccess();
  const timing = startRequestTiming(envelope);
  let res: Http1Response;
  try {
    reportAttemptProgress(ctx, "sending");
    res = await sendChunkedRequest({
      url: new URL(streamGenerateContentUrl()),
      headerLines: headerLinesFrom(buildInferenceHeaders({ bearer })),
      payload: Buffer.from(encodeRequestBody(envelope), "utf8"),
      abortSignal: signal,
      poolPartition: CODE_ASSIST_CONNECTIONS,
      ...(ctx.freshConnection ? { freshConnection: true } : {}),
      onRequestWritten: () => {
        reportAttemptProgress(ctx, "sent");
      },
    });
  } catch (error) {
    timing?.failed(error);
    throw error;
  }
  timing?.headers(res);

  if (res.status >= 500) noteRefusedAttempt(ids.trajectoryId);
  await rejectStatus(res, account);
  yield* timing ? timing.body(res.body) : res.body;
};
