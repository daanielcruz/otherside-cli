import type { RequestRecovery } from "@/engine/contract/types.ts";
import { API_MESSAGES_URL } from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export class AnthropicStreamHttpError extends ProviderHttpError {}

export class AnthropicConnectionError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "AnthropicConnectionError";
  }
}

function unrelatedRejection(error: ProviderHttpError): boolean {
  return /prompt is too long|context.{0,20}(?:limit|window)|credit balance|billing_error|authentication_error|permission_error|thinking blocks cannot be modified|must start with a thinking block|invalid.{0,24}signature|messages[.[]|tool_use_id|tool_result/i.test(
    error.body,
  );
}

function eagerTools(tools: unknown[]): unknown[] {
  return tools
    .filter(
      (tool) =>
        !isRecord(tool) || (tool.name !== "ToolSearch" && tool.name !== "DeferredToolPlaceholder"),
    )
    .map((tool) => {
      if (!isRecord(tool)) return tool;
      const { defer_loading: _deferred, ...schema } = tool;
      return schema;
    });
}

function eagerToolMessages(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  const notice =
    "ToolSearch is no longer available. Tools listed earlier as deferred that are still available are declared in full: call them directly.";
  const last = messages.at(-1);
  if (!isRecord(last) || (last.role !== "user" && last.role !== "system")) {
    return [...messages, { role: "user", content: [{ type: "text", text: notice }] }];
  }
  return [...messages.slice(0, -1), { ...last, content: withNotice(last.content, notice) }];
}

/** The notice joins the final text block, so the closing message keeps its shape. */
function withNotice(content: unknown, notice: string): unknown {
  if (typeof content === "string") return `${content}\n\n${notice}`;
  const blocks = Array.isArray(content) ? content : [];
  const tail = blocks.at(-1);
  if (isRecord(tail) && tail.type === "text" && typeof tail.text === "string") {
    return [...blocks.slice(0, -1), { ...tail, text: `${tail.text}\n\n${notice}` }];
  }
  return [...blocks, { type: "text", text: notice }];
}

export function createAnthropicRequestRecovery(
  _ctx: RequestContext,
  endpoint = API_MESSAGES_URL,
): RequestRecovery {
  const customRoute = new URL(endpoint).origin !== "https://api.anthropic.com";
  let withoutDisplay = false;
  let withoutDeferred = false;
  let nonStreaming = false;
  return {
    buildOptions: () => (withoutDeferred ? { eagerTools: true } : {}),
    prepare(body) {
      if (!isRecord(body)) return body;
      const prepared = { ...body };
      if (withoutDisplay && isRecord(body.thinking)) {
        const { display: _display, ...thinking } = body.thinking;
        prepared.thinking = thinking;
      }
      if (withoutDeferred && Array.isArray(body.tools)) {
        prepared.tools = eagerTools(body.tools);
        prepared.messages = eagerToolMessages(body.messages);
      }
      if (nonStreaming) prepared.stream = false;
      return prepared;
    },
    recover({ error, body, retrying }) {
      if (!isRecord(body)) return null;
      if (
        error instanceof ProviderHttpError &&
        error.status === 400 &&
        !unrelatedRejection(error)
      ) {
        const thinking = isRecord(body.thinking) ? body.thinking : undefined;
        const display =
          thinking?.type === "adaptive" || thinking?.type === "enabled"
            ? thinking.display
            : undefined;
        const namedDisplay =
          /thinking(?:\.(?:adaptive|enabled))?[.\s_["']+display|display.{0,32}(?:unsupported|not permitted|extra input|invalid)/i.test(
            error.body,
          );
        if (!withoutDisplay && display !== undefined && (customRoute || namedDisplay)) {
          withoutDisplay = true;
          return "repair";
        }
        if (
          !withoutDeferred &&
          Array.isArray(body.tools) &&
          body.tools.some((tool) => isRecord(tool) && tool.defer_loading === true)
        ) {
          withoutDeferred = true;
          // Removing deferred declarations starts a new capability pass on the
          // original envelope, not on the display probe that just failed.
          withoutDisplay = false;
          return "repair";
        }
      }
      if (nonStreaming || body.stream !== true) return null;
      if (
        (error instanceof AnthropicStreamHttpError && error.status >= 500) ||
        (error instanceof ProviderHttpError && error.status === 404) ||
        (error instanceof AnthropicConnectionError && !retrying)
      ) {
        nonStreaming = true;
        return "fallback";
      }
      return null;
    },
  };
}
