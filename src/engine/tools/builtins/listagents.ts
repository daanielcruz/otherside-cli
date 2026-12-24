import { createHash } from "node:crypto";
import { list } from "@/engine/background/tasks/background.ts";
import { isAnsweredAgent } from "@/engine/background/tasks/session-work.ts";
import type { ToolHandler } from "@/engine/tools/contract.ts";
import ListAgentsSchema from "@/harness/tools/ListAgents/tool.json" with { type: "json" };
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const AGENTS_PER_PAGE = 100;
const MAX_CURSOR_LENGTH = ListAgentsSchema.inputSchema.properties.cursor.maxLength;

// Anchor the first unlisted address so eviction of earlier tasks cannot shift the next page.
function agentCursor(ctx: RequestContext, id: string): string {
  const position = JSON.stringify([ctx.sessionId, ctx.agentId, id]);
  return createHash("sha256").update(position).digest("base64url");
}

function* visibleAgents(ctx: RequestContext) {
  const callerId = ctx.agentId ?? ctx.sessionId;
  const seen = new Set<string>();
  for (const task of list()) {
    if (task.kind !== "agent" || task.sessionId !== ctx.sessionId) continue;
    const id = task.forkId ?? task.id;
    if (id === callerId || seen.has(id)) continue;
    seen.add(id);
    yield { id, task };
  }
}

export const ListAgents: ToolHandler = {
  schema: ListAgentsSchema,
  isConcurrencySafe: true,
  async run(call, ctx) {
    if (!isRecord(call.input)) {
      return { tool_use_id: call.id, content: "Expected an input object.", is_error: true };
    }
    const { cursor } = call.input;
    if (
      cursor !== undefined &&
      (typeof cursor !== "string" || !cursor || cursor.length > MAX_CURSOR_LENGTH)
    ) {
      return invalidCursor(call.id);
    }
    const rows: string[] = [];
    for (const { id, task } of visibleAgents(ctx)) {
      if (rows.length === 0 && cursor !== undefined && agentCursor(ctx, id) !== cursor) continue;
      if (rows.length === AGENTS_PER_PAGE) {
        rows.push(`Next page: ListAgents({"cursor":"${agentCursor(ctx, id)}"})`);
        break;
      }
      const label = (task.description ?? task.agentName).replace(/[\r\n\t]/g, " ");
      const status = isAnsweredAgent(task) ? "completed" : task.status;
      rows.push(`[agent] ${id}\t${status}\t${label}`);
    }
    if (rows.length === 0 && cursor !== undefined) return invalidCursor(call.id);
    return {
      tool_use_id: call.id,
      content: rows.length > 0 ? rows.join("\n") : "No agents available to message.",
    };
  },
};

function invalidCursor(callId: string) {
  return {
    tool_use_id: callId,
    content: "Invalid or expired cursor. Omit `cursor` to list from the start.",
    is_error: true,
  };
}
