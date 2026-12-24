import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as tools from "@/engine/tools/registry.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const catalogStamp = join(process.env.OTHERSIDE_CONFIG_DIR ?? "", "replay-catalog");
function addCatalogTool(): void {
  tools.register({
    schema: {
      name: "mcp__fixture__late_tool",
      description: "Checks the fixture catalog.",
      inputSchema: { type: "object", properties: {} },
    },
    run: async (call) => ({ tool_use_id: call.id, content: "available" }),
  });
}
if (existsSync(catalogStamp)) addCatalogTool();

export async function* replayStream(
  ctx: RequestContext,
  prompt: string,
  blocks: ContentBlock[],
): AsyncGenerator<ProviderEvent> {
  const results = blocks.filter(
    (block) => block.type === "tool_result" && block.tool_use_id.startsWith("replay-"),
  );
  const round = results.length;
  const count = prompt === "replay-multiple" || prompt === "replay-catalog" ? 2 : 1;
  if (prompt === "replay-catalog" && round === 1) {
    addCatalogTool();
    writeFileSync(catalogStamp, "registered");
  }
  if (round >= count || (prompt === "replay-parallel" && round === 2)) {
    yield { kind: "text_delta", text: "Final replay reply" };
    yield {
      kind: "usage",
      inputTokens: 41,
      outputTokens: 7,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
    yield { kind: "message_stop", stop_reason: "end_turn" };
    return;
  }
  if (prompt !== "replay-tool-only" && prompt !== "replay-catalog") {
    yield { kind: "thinking_delta", text: `Round ${round + 1} thinking` };
    yield { kind: "thinking_signature", signature: `round-${round + 1}-signature` };
    yield {
      kind: "text_delta",
      text: `Round ${round + 1} commentary`,
      phase: "commentary",
      itemId: `round-${round + 1}`,
    };
  }
  for (let index = 0; index < (prompt === "replay-parallel" ? 2 : 1); index++)
    yield {
      kind: "tool_call_complete",
      id: `replay-${round + index}`,
      name: prompt === "replay-discover" ? "ToolSearch" : "Read",
      input:
        prompt === "replay-discover"
          ? { query: "select:WebFetch" }
          : { file_path: join(ctx.cwd, "boundary.txt") },
    };
  yield {
    kind: "usage",
    inputTokens: 30 + round,
    outputTokens: 5 + round,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
  };
  yield { kind: "message_stop", stop_reason: "tool_calls" };
}
