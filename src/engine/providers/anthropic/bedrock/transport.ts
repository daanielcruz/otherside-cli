import { noteRequestSigner } from "@/engine/accounts/quota-account.ts";
import { defaultComposeForkSystem } from "@/engine/contract/defaults/fork-compose.ts";
import type { ForkSystemInput, ProviderRequest, WireFingerprint } from "@/engine/contract/types.ts";
import { parseModelId } from "@/engine/model/catalog.ts";
import { isEffortlessHaiku, isHaikuFamily } from "@/engine/model/facts/model-family.ts";
import {
  connectionHeaders,
  connectionInit,
  signInConnectionInit,
} from "@/engine/providers/_shared/connection.ts";
import { readResponseBody } from "@/engine/providers/_shared/stream-body.ts";
import {
  bedrockHttpError,
  bedrockStreamException,
  errorTypeFromHeader,
} from "@/engine/providers/anthropic/bedrock/errors.ts";
import { decodeEventStream } from "@/engine/providers/anthropic/bedrock/event-stream.ts";
import {
  bedrockModelAvailable,
  recordDeniedModel,
} from "@/engine/providers/anthropic/bedrock/model-access.ts";
import {
  BEDROCK_SIGNING_SERVICE,
  inferenceProfileId,
  invokeStreamPath,
  runtimeBaseUrl,
} from "@/engine/providers/anthropic/bedrock/models.ts";
import { currentBedrockCredential } from "@/engine/providers/anthropic/bedrock/sign-in.ts";
import {
  type AwsSigningCredentials,
  payloadDigest,
  signRequest,
} from "@/engine/providers/anthropic/bedrock/sigv4.ts";
import { roleSigningCredentials } from "@/engine/providers/anthropic/bedrock/sso-session.ts";
import {
  CLAUDE_CODE_BETA,
  CONTEXT_1M_BETA,
  EFFORT_BETA,
  INTERLEAVED_THINKING_BETA,
  requestOutputConfigHas,
  requestUsesDeferredToolLoading,
  STRUCTURED_OUTPUTS_BETA,
  THINKING_TOKEN_COUNT_BETA,
  TOOL_SEARCH_TOOL_BETA,
} from "@/engine/providers/anthropic/betas.ts";
import {
  ANTHROPIC_VERSION,
  cliUserAgent,
  launchEntrypoint,
  stainlessHeaders,
} from "@/engine/providers/anthropic/client-identity.ts";
import {
  composeClaudeMessages,
  firstUserText,
  phasedHarnessTexts,
} from "@/engine/providers/anthropic/compose.ts";
import type { LaneTransport } from "@/engine/providers/anthropic/lane-transport.ts";
import { claudeUserIdMetadata } from "@/engine/providers/anthropic/metadata.ts";
import {
  billingHeaderLine,
  SUBAGENT_OPENER,
  SYSTEM_OPENER,
} from "@/engine/providers/anthropic/preamble.ts";
import {
  anthropicSignInFor,
  anthropicSignInForQuestion,
  type SessionSignIn,
} from "@/engine/providers/anthropic/request-sign-in.ts";
import {
  translateRequestAnthropic,
  translateResponseAnthropic,
} from "@/engine/providers/anthropic/translate.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";
import type { CacheControl, ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type BedrockCredential, isBedrockSsoCredential } from "@/kernel/storage/credentials.ts";

export const BEDROCK_CACHE_CONTROL: CacheControl = { type: "ephemeral" };

export const BEDROCK_ANTHROPIC_VERSION = "bedrock-2023-05-31";

/**
 * Bedrock's system prompt is three blocks: the billing line (no attestation and
 * no request chain, which only the first-party endpoint reads), the opener, and
 * the whole harness as one cached block.
 */
function bedrockSystemLayout(harness: ComposedHarness, messages: Message[]): ContentBlock[] {
  const { staticTexts, dynamicTexts } = phasedHarnessTexts(harness.systemBlocks);
  const harnessText = [...staticTexts, ...dynamicTexts].join("\n\n");
  return [
    {
      type: "text",
      text: billingHeaderLine(firstUserText(messages), {
        entrypoint: launchEntrypoint(),
        attested: false,
        subagent: false,
      }),
    },
    { type: "text", text: SYSTEM_OPENER, cache_control: BEDROCK_CACHE_CONTROL },
    ...(harnessText
      ? [{ type: "text" as const, text: harnessText, cache_control: BEDROCK_CACHE_CONTROL }]
      : []),
  ];
}

export function composeBedrockMessages(
  harness: ComposedHarness,
  messages: Message[],
  ctx: RequestContext,
): Message[] {
  return composeClaudeMessages(harness, messages, bedrockSystemLayout, ctx);
}

export function composeBedrockForkSystem(input: ForkSystemInput): ContentBlock[] {
  return [
    {
      type: "text",
      text: billingHeaderLine(input.firstPrompt, {
        entrypoint: launchEntrypoint(),
        attested: false,
        subagent: true,
      }),
    },
    { type: "text", text: SUBAGENT_OPENER, cache_control: BEDROCK_CACHE_CONTROL },
    ...defaultComposeForkSystem(input).map((block) => ({
      ...block,
      cache_control: BEDROCK_CACHE_CONTROL,
    })),
  ];
}

export function composeBedrockForkUserBlock(prompt: string): ContentBlock {
  return { type: "text", text: prompt, cache_control: BEDROCK_CACHE_CONTROL };
}

/**
 * Where each beta goes on InvokeModel. The service validates only the body's
 * `anthropic_beta` array and ignores the `anthropic-beta` header, so every beta
 * a request depends on rides the body. The header keeps the client betas it
 * always names; the body carries the request-feature betas.
 */
export interface BedrockBetas {
  header: string[];
  body: string[];
}

export function bedrockBetas(ctx: RequestContext, body: unknown): BedrockBetas {
  const parsed = parseModelId(ctx.model);
  const header: string[] = [];
  if (!isHaikuFamily(parsed.base)) header.push(CLAUDE_CODE_BETA);
  header.push(THINKING_TOKEN_COUNT_BETA);
  if (!isEffortlessHaiku(parsed.base) && requestOutputConfigHas(body, "effort")) {
    header.push(EFFORT_BETA);
  }

  const requestFeatures: string[] = [INTERLEAVED_THINKING_BETA];
  if (parsed.is1m) requestFeatures.push(CONTEXT_1M_BETA);
  if (requestUsesDeferredToolLoading(body)) requestFeatures.push(TOOL_SEARCH_TOOL_BETA);
  requestFeatures.push(THINKING_TOKEN_COUNT_BETA);
  if (requestOutputConfigHas(body, "format")) requestFeatures.push(STRUCTURED_OUTPUTS_BETA);
  return { header, body: requestFeatures };
}

export function bedrockFingerprint(ctx: RequestContext, body?: unknown): WireFingerprint {
  const betas = bedrockBetas(ctx, body);
  return {
    userAgent: cliUserAgent(launchEntrypoint()),
    betaHeaders: betas.header,
    extraHeaders: {
      ...stainlessHeaders(),
      "X-Claude-Code-Session-Id": ctx.sessionId,
      "anthropic-version": ANTHROPIC_VERSION,
      "anthropic-beta": betas.header.join(","),
      "anthropic-dangerous-direct-browser-access": "true",
      "x-app": "cli",
    },
  };
}

/**
 * A Messages body for a Claude model on Bedrock. Context management stays off,
 * no account is named, tool input is not streamed eagerly, and every cache
 * marker is the plain five-minute one: InvokeModel refuses a cache `scope`.
 */
export function translateRequestBedrock(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
): unknown {
  const body = translateRequestAnthropic(ctx, messages, tools, {
    eagerInputStreaming: false,
  }) as Record<string, unknown>;
  delete body.context_management;
  const signIn = anthropicSignInForQuestion(ctx);
  if (signIn !== null) body.metadata = { user_id: claudeUserIdMetadata(ctx.sessionId, "", signIn) };
  if (Array.isArray(body.messages)) body.messages = body.messages.map(withPlainCacheMarkers);
  return body;
}

function withPlainCacheMarkers(message: unknown): unknown {
  if (!isRecord(message) || !Array.isArray(message.content)) return message;
  return { ...message, content: message.content.map(withPlainCacheMarker) };
}

function withPlainCacheMarker(block: unknown): unknown {
  if (!isRecord(block) || block.cache_control === undefined) return block;
  return { ...block, cache_control: BEDROCK_CACHE_CONTROL };
}

export interface BedrockInvocation {
  profileId: string;
  path: string;
  body: Record<string, unknown>;
}

/**
 * The InvokeModel form of a final Messages body: the model moves into the path
 * as the region's inference profile, streaming is the endpoint's, the betas the
 * request needs ride `anthropic_beta`, and the API version closes the body.
 */
export function bedrockInvocation(
  ctx: RequestContext,
  body: unknown,
  region: string,
): BedrockInvocation {
  const source = isRecord(body) ? body : {};
  const betas = bedrockBetas(ctx, source).body;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === "model" || key === "stream") continue;
    if (key === "output_config") out.anthropic_beta = betas;
    out[key] = value;
  }
  if (out.anthropic_beta === undefined) out.anthropic_beta = betas;
  out.anthropic_version = BEDROCK_ANTHROPIC_VERSION;
  const profileId = inferenceProfileId(ctx.model, region);
  return { profileId, path: invokeStreamPath(profileId), body: out };
}

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

/** Re-frames each Bedrock chunk as the Messages stream event it carries. */
async function* messagesEventsFromEventStream(
  raw: AsyncIterable<Uint8Array>,
): AsyncIterable<Uint8Array> {
  for await (const frame of decodeEventStream(raw)) {
    const messageType = frame.headers[":message-type"];
    const payload = textDecoder.decode(frame.payload);
    if (messageType === "exception") {
      throw bedrockStreamException(frame.headers[":exception-type"] ?? "", payload);
    }
    if (messageType === "error") {
      throw bedrockStreamException(
        frame.headers[":error-code"] ?? "",
        JSON.stringify({ message: frame.headers[":error-message"] ?? payload }),
      );
    }
    if (frame.headers[":event-type"] !== "chunk") continue;
    const chunk: unknown = JSON.parse(payload);
    if (!isRecord(chunk) || typeof chunk.bytes !== "string") continue;
    const event: unknown = JSON.parse(Buffer.from(chunk.bytes, "base64").toString("utf8"));
    yield textEncoder.encode(`data: ${JSON.stringify(event)}\n\n`);
  }
}

export function translateResponseBedrock(
  raw: AsyncIterable<Uint8Array>,
  request: ProviderRequest,
): AsyncIterable<TranslatedEvent> {
  return translateResponseAnthropic(messagesEventsFromEventStream(raw), request);
}

/** Errors that mean the temporary credentials expired, not that they are wrong. */
const EXPIRED_CREDENTIAL_TYPES: ReadonlySet<string> = new Set([
  "ExpiredTokenException",
  "ExpiredToken",
]);

/** A Bedrock API key, or AWS credentials to sign with. */
type RequestAuthority = { apiKey: string } | AwsSigningCredentials;

async function requestAuthority(
  credential: BedrockCredential,
  signIn: SessionSignIn,
  refetch: boolean,
): Promise<RequestAuthority> {
  if ("apiKey" in credential) return { apiKey: credential.apiKey };
  if (isBedrockSsoCredential(credential))
    return roleSigningCredentials(credential, signIn, { refetch });
  return credential;
}

/** The authorization headers, computed over the final headers and body: nothing may change after them. */
function authorizationHeaders(
  authority: RequestAuthority,
  region: string,
  url: URL,
  headers: Record<string, string>,
  body: string,
): Record<string, string> {
  if ("apiKey" in authority) return { Authorization: `Bearer ${authority.apiKey}` };
  const digest = { "x-amz-content-sha256": payloadDigest(body) };
  return {
    ...digest,
    ...signRequest({ method: "POST", url, headers: { ...headers, ...digest }, body }, authority, {
      region,
      service: BEDROCK_SIGNING_SERVICE,
      now: new Date(),
    }),
  };
}

function secretsOf(authority: RequestAuthority): string[] {
  if ("apiKey" in authority) return [authority.apiKey];
  return [authority.secretAccessKey, authority.sessionToken ?? ""].filter(Boolean);
}

export const bedrockStream: StreamFn = async function* bedrockStreamFn(
  ctx: RequestContext,
  body: unknown,
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  const signIn = anthropicSignInFor(ctx);
  const credential = await currentBedrockCredential(signIn);
  const invocation = bedrockInvocation(ctx, body, credential.region);
  const fp = bedrockFingerprint(ctx, invocation.body);
  const url = new URL(`${runtimeBaseUrl(credential.region)}${invocation.path}`);
  const payload = JSON.stringify(invocation.body);
  const headers: Record<string, string> = {
    Accept: "application/json",
    "Content-Type": "application/json",
    "User-Agent": fp.userAgent,
    ...fp.extraHeaders,
    ...connectionHeaders(ctx),
  };
  const post = async (refetch: boolean) => {
    const authority = await requestAuthority(credential, signIn, refetch);
    noteRequestSigner(ctx, "anthropic", signIn);
    const response = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        ...authorizationHeaders(authority, credential.region, url, headers, payload),
      },
      body: payload,
      signal,
      ...connectionInit(ctx),
      ...signInConnectionInit("anthropic", signIn),
    });
    return { response, authority };
  };

  let { response, authority } = await post(false);
  // Role credentials can expire while the sign-in itself is still good: fetch them again, once.
  if (
    isBedrockSsoCredential(credential) &&
    EXPIRED_CREDENTIAL_TYPES.has(errorTypeFromHeader(response.headers.get("x-amzn-errortype")))
  ) {
    await response.body?.cancel().catch(() => {});
    ({ response, authority } = await post(true));
  }

  if (!response.ok) {
    if (errorTypeFromHeader(response.headers.get("x-amzn-errortype")) === "AccessDeniedException") {
      recordDeniedModel(ctx.model, signIn);
    }
    const text = await response.text().catch(() => "");
    throw bedrockHttpError(
      {
        status: response.status,
        text: secretsOf(authority).reduce(
          (out, secret) => out.replaceAll(secret, "[redacted]"),
          text,
        ),
        headers: response.headers,
      },
      { model: ctx.model, region: credential.region, profileId: invocation.profileId },
    );
  }
  if (!response.body) throw new Error("bedrock stream: response had no body");
  yield* readResponseBody(response.body);
};

/** Requests sent to Amazon Bedrock's InvokeModel API, signed with the Bedrock sign-in. */
export const bedrockTransport: LaneTransport = {
  fingerprint: bedrockFingerprint,
  translateRequest: translateRequestBedrock,
  translateResponse: translateResponseBedrock,
  stream: bedrockStream,
  recoverableError: (err, ctx, attempt) =>
    classifyProviderError(err, {
      attempt: attempt ?? 1,
      provider: ctx.provider,
      model: ctx.model,
    }),
  usageDetails: { sourceLabel: "AWS" },
  composeMessages: composeBedrockMessages,
  composeForkSystem: composeBedrockForkSystem,
  composeForkUserBlock: composeBedrockForkUserBlock,
  modelAvailable: (model, ctx) => bedrockModelAvailable(model, anthropicSignInForQuestion(ctx)),
  streamEmitsKeepalive: false,
  failureText: ({ detail }) => detail,
};
