import { signInGuidance } from "@/engine/accounts/sign-in-guidance.ts";
import { parseModelId } from "@/engine/model/catalog.ts";
import { signInConnectionInit } from "@/engine/providers/_shared/connection.ts";
import { anthropicCustomHeaders } from "@/engine/providers/anthropic/_infra/custom-headers.ts";
import {
  ANTHROPIC_BETA_WEB_SEARCH,
  API_MESSAGES_URL,
  anthropicWireModelId,
  fingerprint,
} from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import {
  currentRequestAuth,
  messagesAuthHeaders,
  workspaceGuidanceFor,
} from "@/engine/providers/anthropic/auth.ts";
import { applyCchAttestation } from "@/engine/providers/anthropic/cch.ts";
import { anthropicEnvelopeDefaults } from "@/engine/providers/anthropic/envelope.ts";
import { SYSTEM_OPENER, systemBillingHeader } from "@/engine/providers/anthropic/preamble.ts";
import { anthropicSignInFor } from "@/engine/providers/anthropic/request-sign-in.ts";
import { applyAnthropicModelEnvelope } from "@/engine/providers/anthropic/translate.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  messagesSearchTool,
  readSearchStream,
  type WebSearchInput,
  type WebSearchPayload,
} from "./websearch/common.ts";

export async function searchAnthropic(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  const started = Date.now();
  const signIn = anthropicSignInFor(ctx);
  const auth = await currentRequestAuth(signIn);
  // Web search inherits the session model, querying the main-loop model instead of a pinned one.
  const fp = fingerprint(ctx);
  const resp = await fetch(API_MESSAGES_URL, {
    method: "POST",
    headers: messagesAuthHeaders(auth, {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "User-Agent": fp.userAgent,
      ...fp.extraHeaders,
      "anthropic-beta": ANTHROPIC_BETA_WEB_SEARCH,
      ...anthropicCustomHeaders(),
    }),
    body: applyCchAttestation(JSON.stringify(buildBody(input, ctx))),
    ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    ...signInConnectionInit("anthropic", signIn),
  });
  if (resp.status === 401 && auth.kind === "api_key") {
    throw new Error(
      `Anthropic web search API key rejected (HTTP 401) — update your API key or ${signInGuidance("anthropic")}.`,
    );
  }
  if (!resp.ok) {
    const text = await resp.text();
    const guidance = workspaceGuidanceFor(text);
    throw new Error(
      `anthropic web_search returned HTTP ${resp.status}: ${truncateEllipsis(text, 500)}${guidance ? `\n${guidance}` : ""}`,
    );
  }
  const result = await readSearchStream(resp, input);
  return {
    query: input.query,
    provider: ctx.provider,
    ...result,
    durationSeconds: (Date.now() - started) / 1000,
  };
}

function buildBody(input: WebSearchInput, ctx: RequestContext): Record<string, unknown> {
  const firstMessageText = `Perform a web search for the query: ${input.query}`;
  const body: Record<string, unknown> = {
    model: anthropicWireModelId(parseModelId(ctx.model).base),
    messages: [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: firstMessageText,
            cache_control: { type: "ephemeral" },
          },
        ],
      },
    ],
    system: [
      { type: "text", text: systemBillingHeader(anthropicSignInFor(ctx), firstMessageText) },
      {
        type: "text",
        text: SYSTEM_OPENER,
        cache_control: { type: "ephemeral" },
      },
      {
        type: "text",
        text: "You are an assistant for performing a web search tool use",
        cache_control: { type: "ephemeral" },
      },
    ],
    tools: [toolConfig(input)],
    ...anthropicEnvelopeDefaults(),
  };
  applyAnthropicModelEnvelope(body, ctx);
  return body;
}

function toolConfig(input: WebSearchInput): Record<string, unknown> {
  return {
    ...messagesSearchTool(input),
    ...(input.mode === "extended" ? {} : { search_profile: "fast" }),
  };
}
