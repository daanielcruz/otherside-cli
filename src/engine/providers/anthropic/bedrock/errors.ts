import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

/** HTTP status of each exception the response stream can end with. */
const STREAM_EXCEPTION_STATUS: Readonly<Record<string, number>> = {
  internalServerException: 500,
  modelStreamErrorException: 424,
  modelTimeoutException: 408,
  serviceUnavailableException: 503,
  throttlingException: 429,
  validationException: 400,
};

/** `x-amzn-errortype` reads `<Type>:<namespace url>`; the type is what precedes the first colon. */
export function errorTypeFromHeader(value: string | null): string {
  return value?.split(":", 1)[0]?.trim() ?? "";
}

/**
 * The service writes the message as `message` or `Message`, depending on the
 * error. Every Bedrock failure is rewritten to one `{type, message}` body, so
 * classification reads both alike; guidance the user acts on rides `metadata.uiMessage`.
 */
function errorMessage(text: string): string {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return text;
    const message = parsed.message ?? parsed.Message;
    return typeof message === "string" ? message : text;
  } catch {
    return text;
  }
}

const UNSERVED_MODEL_PATTERN =
  /on-demand throughput isn.t supported|provided model identifier is invalid/i;

/** What the user changes when Bedrock will not serve this request as signed: credentials, model or region. */
function modelGuidance(type: string, message: string, route: BedrockRoute): string | null {
  if (type === "ExpiredTokenException" || type === "ExpiredToken") {
    return `These AWS credentials have expired. Sign in with AWS IAM Identity Center, or paste new credentials — ${signInGuidance("anthropic")}.`;
  }
  if (type === "AccessDeniedException") {
    return `Your AWS identity is not allowed to use ${route.model} on Amazon Bedrock in ${route.region}. Pick another model with /model, or ask your AWS administrator for access to it.`;
  }
  if (UNSERVED_MODEL_PATTERN.test(message)) {
    return `Amazon Bedrock does not serve ${route.model} through ${route.profileId} in ${route.region}. Pick another model with /model, or sign in again with a region that offers it.`;
  }
  return null;
}

export interface BedrockRoute {
  model: string;
  region: string;
  profileId: string;
}

export function bedrockHttpError(
  response: { status: number; text: string; headers: Headers },
  route: BedrockRoute,
): ProviderHttpError {
  const type = errorTypeFromHeader(response.headers.get("x-amzn-errortype"));
  const message = errorMessage(response.text);
  const guidance = modelGuidance(type, message, route);
  return new ProviderHttpError({
    provider: "anthropic",
    status: response.status,
    body: JSON.stringify({
      type,
      message,
      ...(guidance ? { metadata: { uiMessage: `${guidance} ${message}` } } : {}),
    }),
    headers: response.headers,
  });
}

/** An exception frame ends the stream: `:exception-type` names it and the payload carries its message. */
export function bedrockStreamException(exceptionType: string, payload: string): ProviderHttpError {
  const type = exceptionType.charAt(0).toUpperCase() + exceptionType.slice(1);
  return new ProviderHttpError({
    provider: "anthropic",
    status: STREAM_EXCEPTION_STATUS[exceptionType] ?? 500,
    body: JSON.stringify({ type, message: errorMessage(payload) }),
  });
}
