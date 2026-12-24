import type { ForkSystemInput } from "@/engine/contract/types.ts";
import { parseModelId } from "@/engine/model/catalog.ts";
import { markReasoningReplayRejected } from "@/engine/providers/_shared/reasoning-replay-state.ts";
import {
  getRetryDelay,
  ProviderHttpError,
  parseRetryAfterHeader,
} from "@/engine/providers/_shared/retry.ts";
import { fingerprint } from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { checkOpus1mAccess, checkSonnet1mAccess } from "@/engine/providers/anthropic/access.ts";
import {
  applyTrailingCacheControl,
  composeAnthropicMessages,
} from "@/engine/providers/anthropic/compose.ts";
import { directFailureText } from "@/engine/providers/anthropic/error-text.ts";
import type { LaneTransport } from "@/engine/providers/anthropic/lane-transport.ts";
import { SUBAGENT_OPENER, subagentBillingHeader } from "@/engine/providers/anthropic/preamble.ts";
import { createAnthropicRequestRecovery } from "@/engine/providers/anthropic/request-recovery.ts";
import {
  anthropicSignInForQuestion,
  type SessionSignIn,
} from "@/engine/providers/anthropic/request-sign-in.ts";
import { ApiKeyRejection, anthropicStream } from "@/engine/providers/anthropic/stream.ts";
import {
  translateRequestAnthropic,
  translateResponseAnthropic,
} from "@/engine/providers/anthropic/translate.ts";
import { searchAnthropic } from "@/engine/tools/anthropic.ts";
import { classifyProviderError } from "@/engine/transport/_infra/classify/classify.ts";
import { CACHE_CONTROL_1H } from "@/engine/transport/cache/index.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

// Total stream attempts for HTTP 529 / overloaded before failing terminal.
const ANTHROPIC_OVERLOAD_MAX_ATTEMPTS = 3;

/** Whether a direct sign-in can use `modelId`; null asks for a sign-in that can no longer be used. */
export function directModelAvailable(modelId: string, signIn: SessionSignIn | null): boolean {
  const parsed = parseModelId(modelId);
  if (!parsed.is1m) return true;
  if (parsed.base.includes("claude-opus")) return checkOpus1mAccess();
  if (parsed.base.includes("claude-sonnet")) return checkSonnet1mAccess(signIn);
  return true;
}

function modelAvailable(modelId: string, ctx: RequestContext | null): boolean {
  return directModelAvailable(modelId, anthropicSignInForQuestion(ctx));
}

// A replayed thinking block whose signature the API can no longer verify
// (history that crossed a provider or credential switch) is rejected as a 400.
// Each rejection shape names the thinking block directly, so a plain validation
// error on some other field never suppresses the session.
function carriesThinkingReplayRejection(err: unknown, body: string): boolean {
  if (!(err instanceof ProviderHttpError) || err.status !== 400) return false;
  const message = err instanceof Error ? err.message : "";
  const haystack = `${body}\n${message}`;
  return /thinking blocks cannot be modified|must start with a thinking block|invalid[^\n]{0,24}signature[^\n]{0,24}thinking/i.test(
    haystack,
  );
}

function composeForkSystem(input: ForkSystemInput, ctx: RequestContext): ContentBlock[] {
  const sysBody = input.body.trim().length > 0 ? input.body : `You are the ${input.name} fork.`;
  const folded = input.envTail ? `${sysBody}\n\n${input.envTail}` : sysBody;
  return [
    {
      type: "text",
      text: subagentBillingHeader(
        anthropicSignInForQuestion(ctx),
        input.firstPrompt,
        input.previousRequestId,
        ctx.promptPosition,
      ),
    },
    { type: "text", text: SUBAGENT_OPENER, cache_control: CACHE_CONTROL_1H },
    { type: "text", text: folded, cache_control: CACHE_CONTROL_1H },
  ];
}

/** Requests sent straight to the Anthropic API, signed with a subscription or an API key. */
export const directTransport: LaneTransport = {
  fingerprint,
  translateRequest: translateRequestAnthropic,
  translateResponse: translateResponseAnthropic,
  stream: anthropicStream,
  createRequestRecovery: createAnthropicRequestRecovery,
  retryBudget: (ctx) =>
    ctx.cacheRole ||
    ctx.requestRole ||
    ctx.isCompaction ||
    ctx.agentOwnerId ||
    ctx.isForkChild ||
    ctx.agentic === false
      ? undefined
      : { maxAttempts: 11, maxElapsedMs: Infinity },
  recoverableError: (err, ctx, attempt) => {
    const body = err instanceof ProviderHttpError ? err.body : "";
    // A replayed thinking block was rejected. Drop thinking replay for the rest
    // of the session and retry once — the rebuilt body omits it. Only the first
    // hit retries; a still-failing turn falls through to a normal failure.
    if (
      carriesThinkingReplayRejection(err, body) &&
      markReasoningReplayRejected(ctx.sessionId, ctx.provider)
    ) {
      return { kind: "retry", delayMs: 0, reason: "dropped stale thinking replay" };
    }
    const decision = classifyProviderError(err, {
      attempt: attempt ?? 1,
      provider: ctx.provider,
      model: ctx.model,
    });
    if (err instanceof ApiKeyRejection && err.shouldRetryHeader !== "false") {
      return {
        kind: "retry",
        delayMs: getRetryDelay(attempt ?? 1, parseRetryAfterHeader(err.retryAfterHeader)),
        reason: decision.reason,
        status: 401,
        message: decision.message,
      };
    }
    // Cap 529/overload fallbacks so a sustained capacity blip fails after a few
    // tries instead of chewing the full stream retry budget.
    if (
      decision.kind === "retry" &&
      decision.status === 529 &&
      (attempt ?? 1) >= ANTHROPIC_OVERLOAD_MAX_ATTEMPTS
    ) {
      return {
        kind: "fail",
        reason: decision.reason,
        userMessage: decision.reason,
        status: decision.status,
        message: decision.message,
      };
    }
    return decision;
  },
  webSearch: searchAnthropic,
  usageDetails: { sourceLabel: "Anthropic OAuth", hasPlanPanel: true },
  composeMessages: composeAnthropicMessages,
  applyTrailingCacheControl,
  composeForkSystem,
  composeForkUserBlock: (prompt) => ({
    type: "text",
    text: prompt,
    cache_control: CACHE_CONTROL_1H,
  }),
  modelAvailable,
  streamEmitsKeepalive: true,
  // The edge sends `event: ping` ~every 25s, so the byte-level transport
  // watchdog owns dead-stream detection. Fork turns drop the streamed thinking
  // summary (see translate.ts), so a heavy-reasoning phase emits zero
  // ProviderEvents for minutes on an otherwise-live socket; raise the
  // content-idle deadline as the backstop so it never false-stalls a healthy
  // think before the first content block.
  contentIdleTimeoutMs: 600_000,
  failureText: directFailureText,
};
