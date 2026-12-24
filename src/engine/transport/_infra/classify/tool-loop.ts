import { producedAccount } from "@/engine/accounts/session-sign-in.ts";
import {
  WITHHELD_REFUSAL_TEXT,
  withholdRefusal,
} from "@/engine/contract/defaults/withheld-refusals.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  type ContextUsageSnapshot,
  mergeContextUsageSnapshot,
} from "@/engine/session/usage/snapshot.ts";
import { capOutputTokens } from "@/engine/transport/_infra/classify/oneshot.ts";
import { ReadingBudget } from "@/engine/transport/_infra/classify/reading-budget.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ContentBlock, Message, ToolCall } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface LoopTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  run(input: unknown, signal: AbortSignal): Promise<LoopToolResult>;
}

export interface LoopToolResult {
  content: string;
  isError: boolean;
}

export interface ToolLoopOptions {
  systemPrompt?: string;
  userPrompt: string;
  tools: readonly LoopTool[];
  maxToolTurns: number;
  effort?: EffortLevel;
  disableThinking?: boolean;
  maxOutputTokens?: number;
}

export type ToolLoopResult =
  | { kind: "text"; text: string }
  | { kind: "turn_limit" }
  | { kind: "context_limit" }
  | { kind: "failed"; error: string };

export const READING_BUDGET_USED =
  "The reading budget for this run is used up, so this tool did not run. Answer now from what you have already read, without calling any tool.";

interface ModelReply {
  text: string;
  thinking: string;
  signature: string;
  calls: ToolCall[];
  usage: ContextUsageSnapshot | null;
}

// Keeps nothing: the conversation lives only in this call.
export async function runToolLoop(
  ctx: RequestContext,
  opts: ToolLoopOptions,
): Promise<ToolLoopResult> {
  const provider = providers.get(ctx.provider);
  const signal = ctx.abortSignal ?? new AbortController().signal;
  const declarations = opts.tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
  const tools = new Map(opts.tools.map((tool) => [tool.name, tool]));
  const budget = ReadingBudget.of(ctx, declarations, opts.maxOutputTokens);
  let answerNow = false;
  const messages: Message[] = [
    ...(opts.systemPrompt
      ? [{ role: "system" as const, content: [{ type: "text" as const, text: opts.systemPrompt }] }]
      : []),
    { role: "user", content: [{ type: "text", text: opts.userPrompt }] },
  ];
  const callCtx: RequestContext = {
    ...ctx,
    sessionId: `${ctx.sessionId}/tool-loop-${uuidv4().slice(0, 8)}`,
    effort: opts.effort ?? null,
    agentic: false,
    disableThinking: opts.disableThinking ?? true,
  };
  for (let turn = 0; ; turn++) {
    signal.throwIfAborted();
    const reply = await modelReply(callCtx, provider, () => {
      const cached = provider.applyTrailingCacheControl?.(messages, callCtx) ?? messages;
      const body = provider.translateRequest(callCtx, cached, declarations);
      if (opts.maxOutputTokens !== undefined) capOutputTokens(body, opts.maxOutputTokens);
      return body;
    });
    signal.throwIfAborted();
    if ("error" in reply) return { kind: "failed", error: reply.error };
    if (reply.calls.length === 0) {
      if (reply.text.trim().length === 0)
        return { kind: "failed", error: "model returned empty response" };
      return { kind: "text", text: reply.text };
    }
    if (answerNow) return { kind: "context_limit" };
    if (turn === opts.maxToolTurns) return { kind: "turn_limit" };
    messages.push({
      role: "assistant",
      content: replyBlocks(callCtx, reply),
      ...(reply.usage ? { usage: reply.usage } : {}),
    });
    const results: ContentBlock[] = [];
    for (const call of reply.calls)
      results.push(resultBlock(call, await runCall(tools, call, signal)));
    let answered: Message = { role: "user", content: results };
    if (budget && !budget.fits([...messages, answered])) {
      answerNow = true;
      const unread = { content: READING_BUDGET_USED, isError: true };
      answered = { role: "user", content: reply.calls.map((call) => resultBlock(call, unread)) };
    }
    messages.push(answered);
  }
}

async function modelReply(
  ctx: RequestContext,
  provider: ReturnType<typeof providers.get>,
  buildBody: () => unknown,
): Promise<ModelReply | { error: string }> {
  const reply = emptyReply();
  try {
    for await (const event of streamWithRetry(ctx, provider, buildBody)) {
      if (event.kind === "text_delta") reply.text += event.text;
      else if (event.kind === "thinking_delta") reply.thinking += event.text;
      else if (event.kind === "thinking_signature") reply.signature = event.signature;
      else if (event.kind === "tool_call_complete" && !event.serverHandled)
        reply.calls.push({ id: event.id, name: event.name, input: event.input });
      else if (event.kind === "usage")
        reply.usage = mergeContextUsageSnapshot(reply.usage ?? EMPTY_USAGE, event);
      else if (event.kind === "stream_reset") Object.assign(reply, emptyReply());
      else if (event.kind === "message_stop") {
        if (event.stop_reason === "refusal") {
          withholdRefusal([event.refusal, reply.text]);
          return { error: WITHHELD_REFUSAL_TEXT };
        }
        break;
      } else if (event.kind === "error") return { error: event.error };
      else if (event.kind === "quota_exhausted") return { error: event.message };
    }
  } catch (error) {
    ctx.abortSignal?.throwIfAborted();
    return { error: `model stream failed: ${error instanceof Error ? error.message : "unknown"}` };
  }
  return reply;
}

const EMPTY_USAGE: ContextUsageSnapshot = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0,
};

function emptyReply(): ModelReply {
  return { text: "", thinking: "", signature: "", calls: [], usage: null };
}

function resultBlock(call: ToolCall, result: LoopToolResult): ContentBlock {
  return {
    type: "tool_result",
    tool_use_id: call.id,
    content: result.content,
    ...(result.isError ? { is_error: true } : {}),
  };
}

function replyBlocks(ctx: RequestContext, reply: ModelReply): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (reply.thinking.length > 0 || reply.signature.length > 0) {
    const account = producedAccount(ctx, ctx.provider);
    blocks.push({
      type: "thinking",
      text: reply.thinking,
      producedBy: ctx.provider,
      producedModel: ctx.model,
      ...(reply.signature ? { signature: reply.signature } : {}),
      ...(account ? { producedAccount: account } : {}),
    });
  }
  if (reply.text.length > 0) blocks.push({ type: "text", text: reply.text });
  for (const call of reply.calls)
    blocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.input });
  return blocks;
}

async function runCall(
  tools: ReadonlyMap<string, LoopTool>,
  call: ToolCall,
  signal: AbortSignal,
): Promise<LoopToolResult> {
  const tool = tools.get(call.name);
  if (!tool)
    return {
      content: `There is no ${call.name} tool. The tools are ${[...tools.keys()].join(", ")}.`,
      isError: true,
    };
  return tool.run(call.input, signal);
}
