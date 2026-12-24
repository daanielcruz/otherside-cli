import { isGlm54 } from "@/engine/model/facts/model-family.ts";
import { zaiRequestSigning } from "@/engine/providers/zai/auth.ts";
import { buildZaiEnvelope } from "@/engine/providers/zai/envelope.ts";
import {
  API_MESSAGES_URL,
  authHeader,
  fingerprint,
  ZCODE_BETA_WEB_SEARCH,
} from "@/engine/providers/zai/fingerprint.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import {
  readSearchStream,
  type WebSearchInput,
  type WebSearchPayload,
} from "./websearch/common.ts";

const WEB_SEARCH_MAX_TOKENS = 4096;
const WEB_SEARCH_MAX_USES = 8;

export async function searchZai(
  input: WebSearchInput,
  ctx: RequestContext,
): Promise<WebSearchPayload> {
  const started = Date.now();
  const { chatCredential, connection } = await zaiRequestSigning(ctx);
  const fp = fingerprint(ctx, ZCODE_BETA_WEB_SEARCH);
  const response = await fetch(API_MESSAGES_URL, {
    ...connection,
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": fp.userAgent,
      ...fp.extraHeaders,
      ...authHeader(chatCredential),
    },
    ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    body: JSON.stringify(buildZaiWebSearchBody(input.query, ctx)),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(
      `zai web_search returned HTTP ${response.status}: ${truncateEllipsis(text, 500)}`,
    );
  }
  const result = await readSearchStream(response, input);
  return {
    query: input.query,
    provider: ctx.provider,
    ...result,
    durationSeconds: (Date.now() - started) / 1000,
  };
}

export function buildZaiWebSearchBody(query: string, ctx: RequestContext): Record<string, unknown> {
  const system = [
    { type: "text", text: "You are an assistant for performing a web search tool use." },
  ];
  const messages = [
    {
      role: "user",
      content: [{ type: "text", text: `Perform a web search for the query: ${query}` }],
    },
  ];
  const tools = [
    { type: "web_search_20260209", name: "web_search", max_uses: WEB_SEARCH_MAX_USES },
  ];
  if (isGlm54(ctx.model)) {
    const body = buildZaiEnvelope({
      ctx: { ...ctx, effort: "low" },
      modelBase: "glm-5.4",
      wireSystem: system,
      wireMessages: messages,
      tools,
    });
    body.max_tokens = WEB_SEARCH_MAX_TOKENS;
    return body;
  }
  return {
    model: "GLM-5.2",
    max_tokens: WEB_SEARCH_MAX_TOKENS,
    system,
    messages,
    tools,
    tool_choice: { type: "auto" },
    stream: true,
  };
}
