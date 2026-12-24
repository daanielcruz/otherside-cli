import { invalid, parseInput } from "@/engine/tools/common.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import { WebSearchSchema } from "@/engine/tools/dynamic/WebSearch.ts";
import { searchToolResult } from "@/engine/tools/websearch/common.ts";
import { searchFor } from "@/engine/tools/websearch/fallback.ts";
import { AccountSuspendedError } from "@/kernel/std/types/error-meta.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";

export const WebSearch: ToolHandler = {
  schema: {
    name: WebSearchSchema.name,
    description: WebSearchSchema.description,
    inputSchema: WebSearchSchema.inputSchema,
  },
  isConcurrencySafe: true,
  async run(call, ctx): Promise<ToolResult> {
    const input = parseInput(call as ToolCall);
    if (typeof input === "string") return invalid(call.id, input);
    try {
      const payload = await searchFor(input, ctx);
      return searchToolResult(payload, call.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const result = invalid(call.id, msg);
      return err instanceof AccountSuspendedError ? { ...result, stopsTurn: true } : result;
    }
  },
};
