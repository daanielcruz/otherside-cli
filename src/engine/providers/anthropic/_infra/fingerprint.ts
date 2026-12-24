import { createHash } from "node:crypto";
import { providerEndpoint } from "@/devtools/config.ts";
import type { SessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import type { WireFingerprint } from "@/engine/contract/types.ts";
import { CLAUDE_CODE_VERSION } from "@/engine/contract/wire-version.ts";
import { parseModelId } from "@/engine/model/catalog.ts";
import { isEffortlessHaiku, isHaikuFamily } from "@/engine/model/facts/model-family.ts";
import { latchFastModeIf } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import {
  ADVANCED_TOOL_USE_BETA,
  CLAUDE_CODE_BETA,
  CONTEXT_1M_BETA,
  CONTEXT_MANAGEMENT_BETA,
  EFFORT_BETA,
  EXTENDED_CACHE_TTL_BETA,
  FAST_MODE_BETA,
  INTERLEAVED_THINKING_BETA,
  OAUTH_BETA,
  PROMPT_CACHING_SCOPE_BETA,
  REDACT_THINKING_BETA,
  requestOutputConfigHas,
  requestUsesDeferredToolLoading,
  SIDE_QUERY_BETA,
  STRUCTURED_OUTPUTS_BETA,
  THINKING_BINDING_BETA,
  THINKING_TOKEN_COUNT_BETA,
} from "@/engine/providers/anthropic/betas.ts";
import {
  ANTHROPIC_VERSION,
  cliUserAgent,
  launchEntrypoint,
  stainlessHeaders,
  type WireEntrypoint,
} from "@/engine/providers/anthropic/client-identity.ts";
import {
  anthropicCredentialOf,
  anthropicSignInForQuestion,
} from "@/engine/providers/anthropic/request-sign-in.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { credentialsSnapshot, resolveAnthropicSignIn } from "@/kernel/storage/credentials.ts";

export {
  ADVANCED_TOOL_USE_BETA,
  CLAUDE_CODE_VERSION,
  EXTENDED_CACHE_TTL_BETA,
  FAST_MODE_BETA,
  OAUTH_BETA,
  REDACT_THINKING_BETA,
  STRUCTURED_OUTPUTS_BETA,
};
export const CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";

export const OAUTH_AUTHORIZE_URL = providerEndpoint(
  "anthropic",
  "authorize",
  "https://claude.com/cai/oauth/authorize",
);
export const OAUTH_TOKEN_URL = providerEndpoint(
  "anthropic",
  "token",
  "https://platform.claude.com/v1/oauth/token",
);
export const OAUTH_REDIRECT_URI = "https://platform.claude.com/oauth/code/callback";

export const API_MESSAGES_URL = providerEndpoint(
  "anthropic",
  "messages",
  "https://api.anthropic.com/v1/messages?beta=true",
);
export const API_USAGE_URL = providerEndpoint(
  "anthropic",
  "usage",
  "https://api.anthropic.com/api/oauth/usage",
);

export const LOGIN_SCOPES = [
  "org:create_api_key",
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
  "user:plugins",
];

export const REFRESH_SCOPES = [
  "user:profile",
  "user:inference",
  "user:sessions:claude_code",
  "user:mcp_servers",
  "user:file_upload",
  "user:plugins",
];

/** Grants a spoken conversation; requested only when a call starts. */
export const VOICE_SCOPE = "user:voice";

/** Scopes a stored token keeps across refreshes once it has been granted them. */
export const KEPT_SCOPES = [VOICE_SCOPE];

export const UA_AXIOS = "axios/1.15.2";

const REQUEST_CLASS_HEADER = "x-claude-code-request-class";
const SERVED_REQUEST_CLASS_HEADER = "x-claude-1p-request-class";
const AGENT_TYPE_HEADER = "x-claude-code-agent-type";
const PROMPT_ID_HEADER = "x-claude-code-prompt-id";
type RequestClass = "main" | "subagent" | "compaction" | "auxiliary";

/**
 * How the service is told to serve a request: the conversation, an agent the
 * conversation waits on, a workflow's agent, or a side job that summarizes or
 * extracts. A request that compacts the conversation or recalls memory is
 * served as the conversation's own work.
 */
type ServedRequestClass = "main" | "blocking-subagent" | "background-task" | "summary-extraction";

function servedRequestClass(ctx: RequestContext, kind: RequestClass): ServedRequestClass {
  if (kind === "subagent")
    return ctx.workflowAgent === true ? "background-task" : "blocking-subagent";
  if (kind === "auxiliary" && ctx.requestRole !== "memory_recall") return "summary-extraction";
  return "main";
}

/** The agent type an agent's requests name: ours by id, a user's or a project's as `custom`. */
function agentTypeName(ctx: RequestContext): string | undefined {
  if (ctx.agentType === undefined) return undefined;
  return ctx.agentTypeIsBuiltin === true ? ctx.agentType : "custom";
}

// First-party Haiku wire id is always the dated config string.
// Catalog may still list the undated alias.
const WIRE_MODEL_OVERRIDES: Record<string, string> = {
  "claude-haiku-4-5": "claude-haiku-4-5-20251001",
};

export function anthropicWireModelId(base: string, _userTopLevelTurn?: boolean): string {
  return WIRE_MODEL_OVERRIDES[base] ?? base;
}

function buildModelBetas(
  base: string,
  is1m: boolean,
  agentic: boolean,
  fastModeLatched: boolean,
  structuredOutput: boolean,
  deferredToolLoading: boolean,
  extendedCacheTtl: boolean,
  redactThinking: boolean,
  thinkingBinding: boolean,
  outputEffort: boolean,
  sideQuery: boolean,
): string[] {
  const haiku = isHaikuFamily(base);
  const effortlessHaiku = isEffortlessHaiku(base);
  // Non-agentic side queries omit request-feature betas. Effort and structured
  // output track the request body, while the quota probe omits both.
  const sideQueryPath = !agentic;
  const out: string[] = [];
  if (!haiku) out.push(CLAUDE_CODE_BETA);
  out.push(OAUTH_BETA);
  if (is1m) out.push(CONTEXT_1M_BETA);
  out.push(INTERLEAVED_THINKING_BETA);
  if (!effortlessHaiku && redactThinking) out.push(REDACT_THINKING_BETA);
  out.push(CONTEXT_MANAGEMENT_BETA);
  out.push(PROMPT_CACHING_SCOPE_BETA);
  // Agentic haiku carries the CLI beta header after the cache headers rather than before them, unlike opus and sonnet.
  if (haiku && agentic) out.push(CLAUDE_CODE_BETA);
  out.push(THINKING_TOKEN_COUNT_BETA);
  if (sideQueryPath) {
    if (sideQuery) out.push(SIDE_QUERY_BETA);
    if (outputEffort) out.push(EFFORT_BETA);
    if (structuredOutput) out.push(STRUCTURED_OUTPUTS_BETA);
    if (thinkingBinding) out.push(THINKING_BINDING_BETA);
    if (extendedCacheTtl) out.push(EXTENDED_CACHE_TTL_BETA);
    return out;
  }
  if (deferredToolLoading) out.push(ADVANCED_TOOL_USE_BETA);
  if (!effortlessHaiku) out.push(EFFORT_BETA);
  if (structuredOutput) out.push(STRUCTURED_OUTPUTS_BETA);
  if (thinkingBinding) out.push(THINKING_BINDING_BETA);
  if (fastModeLatched) out.push(FAST_MODE_BETA);
  if (extendedCacheTtl) out.push(EXTENDED_CACHE_TTL_BETA);
  return out;
}

export const ANTHROPIC_BETA_WEB_SEARCH = [
  CLAUDE_CODE_BETA,
  OAUTH_BETA,
  CONTEXT_1M_BETA,
  INTERLEAVED_THINKING_BETA,
  CONTEXT_MANAGEMENT_BETA,
  PROMPT_CACHING_SCOPE_BETA,
  EFFORT_BETA,
].join(",");

export function uaCli(signIn: SessionSignIn | null): string {
  return cliUserAgent(wireEntrypoint(signIn));
}

/**
 * An API key can only pay on the SDK surface: the interactive CLI identity is
 * subscription-credit traffic and the service refuses it for keys with
 * "credit balance is too low" (wire-verified 2026-10-23: the refusal tracks
 * `cc_entrypoint=cli`, and the identical request under `sdk-cli` succeeds,
 * streaming included).
 */
function anthropicApiKeyCredentialActive(signIn: SessionSignIn | null): boolean {
  if (signIn === null) return false;
  if (signIn.kind === "extra") return anthropicCredentialOf(signIn)?.lane === "api_key";
  // Stored sign-ins are only consulted outside the test runner: reading the real
  // credential store mid-test would make wire goldens depend on the machine's
  // saved credentials and on cross-suite write order.
  const stored = process.env.BUN_TEST ? {} : credentialsSnapshot();
  return resolveAnthropicSignIn(stored)?.lane === "api_key";
}

/**
 * The entrypoint names the launch surface on the wire (user-agent suffix and
 * billing attribution), derived from the launch mode: a `--print`
 * run is the SDK CLI (`sdk-cli`), everything else is the interactive `cli`.
 * API-key credit rides the SDK surface in every mode, per the rule above.
 */
export function wireEntrypoint(signIn: SessionSignIn | null): WireEntrypoint {
  if (anthropicApiKeyCredentialActive(signIn)) return "sdk-cli";
  return launchEntrypoint();
}

export function uaClaudeCode(): string {
  return `claude-code/${CLAUDE_CODE_VERSION}`;
}

/** Percent-encodes `%` and anything outside printable ASCII, so a name is always a valid header value. */
function encodeHeaderText(value: string): string {
  return value.replace(/%|[^\x20-\x7e]/gu, (character) => encodeURIComponent(character));
}

function subagentWireId(agentOwnerId: string): string {
  return `a${createHash("sha256").update(agentOwnerId).digest("hex").slice(0, 16)}`;
}

function requestThinkingType(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
  const thinking = (body as Record<string, unknown>).thinking;
  if (typeof thinking !== "object" || thinking === null || Array.isArray(thinking))
    return undefined;
  return (thinking as Record<string, unknown>).type;
}

function requestUsesAdaptiveThinking(body: unknown): boolean {
  return requestThinkingType(body) === "adaptive";
}

// Every request that reasons opts into the server dropping replayed thinking
// that no longer matches its context, instead of rejecting the request.
function requestUsesThinking(body: unknown): boolean {
  const type = requestThinkingType(body);
  return type === "adaptive" || type === "enabled";
}

function requestClass(ctx: RequestContext): RequestClass {
  if (ctx.isCompaction === true) return "compaction";
  if (ctx.agentic === false || ctx.cacheRole === "side-question") return "auxiliary";
  if (ctx.agentOwnerId !== undefined || ctx.isForkChild === true) return "subagent";
  return "main";
}

// Extended (1h) cache TTL is negotiated per request: the beta header and the
// body's cache_control ttl fields must agree, so this single predicate decides
// both. Subagents, fork children, and non-agentic side queries stay on the
// default ephemeral cache.
export function requestQualifiesForExtendedCacheTtl(ctx: RequestContext): boolean {
  // A side question shares the parent cache prefix without writing its own
  // entries, so it never carries the extended-ttl beta.
  if (ctx.cacheRole === "side-question") return false;
  return (
    ctx.requestRole === "memory_recall" ||
    (ctx.agentic !== false && ctx.agentOwnerId === undefined && ctx.isForkChild !== true)
  );
}

export function fingerprint(ctx: RequestContext, body?: unknown): WireFingerprint {
  const parsed = parseModelId(ctx.model);
  const agentic = ctx.agentic !== false;
  const signIn = anthropicSignInForQuestion(ctx);
  const fastModeLatched = latchFastModeIf(signIn, ctx.fastMode === true);
  const extendedCacheTtl = requestQualifiesForExtendedCacheTtl(ctx);
  const redactThinking =
    requestUsesAdaptiveThinking(body) &&
    ctx.disableThinking !== true &&
    (ctx.showThinkingSummaries === false || ctx.suppressThinkingSummary === true);
  const requestKind = requestClass(ctx);
  const servedClass = servedRequestClass(ctx, requestKind);
  const betas = buildModelBetas(
    parsed.base,
    parsed.is1m,
    agentic,
    fastModeLatched,
    ctx.cacheRole === "title" || requestOutputConfigHas(body, "format"),
    requestUsesDeferredToolLoading(body),
    extendedCacheTtl,
    redactThinking,
    requestUsesThinking(body) && ctx.disableThinking !== true,
    requestOutputConfigHas(body, "effort"),
    // A side job the service serves as summary or extraction work says so.
    !agentic && servedClass === "summary-extraction",
  );
  const userAgent = uaCli(signIn);

  const extraHeaders: Record<string, string> = {
    ...stainlessHeaders(),
    "X-Claude-Code-Session-Id": ctx.sessionId,
    "anthropic-version": ANTHROPIC_VERSION,
    "anthropic-beta": betas.join(","),
    "anthropic-dangerous-direct-browser-access": "true",
    "x-app": "cli",
    "x-client-request-id": uuidv4(),
  };

  if (ctx.agentOwnerId !== undefined) {
    extraHeaders["x-claude-code-agent-id"] = subagentWireId(ctx.agentOwnerId);
  }

  if (ctx.parentAgentOwnerId !== undefined) {
    extraHeaders["x-claude-code-parent-agent-id"] = subagentWireId(ctx.parentAgentOwnerId);
  }

  // A main or agent request names the prompt its turn answers; work the client
  // does on its own behalf does not.
  if (ctx.promptPosition !== undefined && (requestKind === "main" || requestKind === "subagent")) {
    extraHeaders[PROMPT_ID_HEADER] = ctx.promptPosition.promptId;
  }

  extraHeaders[REQUEST_CLASS_HEADER] = requestKind;
  extraHeaders[SERVED_REQUEST_CLASS_HEADER] = servedClass;
  const agentType = requestKind === "subagent" ? agentTypeName(ctx) : undefined;
  if (agentType !== undefined) extraHeaders[AGENT_TYPE_HEADER] = encodeHeaderText(agentType);

  return {
    userAgent,
    betaHeaders: betas,
    extraHeaders,
  };
}
