import { recordPayloadDiagnostic } from "@/devtools/payload.ts";
import { marshalMcpContent } from "@/kernel/mcp/client/output/handler.ts";
import { loadEnabledMcpConfig } from "@/kernel/mcp/config.ts";
import type { McpClient, McpJsonConfig } from "@/kernel/mcp/protocol/types.ts";
import {
  parseWireToolName,
  sanitizeNamePart,
  wireToolName,
} from "@/kernel/mcp/protocol/wire-name.ts";
import { isAbortError } from "@/kernel/std/stream/abort.ts";
import type { ToolProgressSink } from "@/kernel/std/types/events.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";
import { type McpCallOutcome, type McpCallStart, runMcpToolCall } from "./call-runner.ts";
import { turnCallOptions } from "./progress.ts";
import { clientFor } from "./registry.ts";
import { notifyMcpServerUsed } from "./use-listener.ts";

export interface McpPersistContext {
  cwd: string;
  sessionId: string;
}

function findServer(
  cfg: McpJsonConfig,
  serverHint: string,
): [string, McpJsonConfig["mcpServers"][string]] | null {
  for (const [name, server] of Object.entries(cfg.mcpServers)) {
    if (sanitizeNamePart(name) === serverHint) return [name, server];
  }
  return null;
}

function err(toolUseId: string, message: string): ToolResult {
  return { tool_use_id: toolUseId, content: message, is_error: true };
}

async function resolveOriginalTool(
  client: McpClient,
  serverName: string,
  toolName: string,
): Promise<string | null> {
  const tools = await client.listTools();
  for (const tool of tools) {
    if (wireToolName(serverName, tool.name) === toolName) return tool.name;
  }
  return null;
}

export async function dispatchMcp(req: {
  toolUseId: string;
  toolName: string;
  args: unknown;
  persistCtx?: McpPersistContext;
  ownerId?: string | undefined;
  signal?: AbortSignal;
  progressSink?: ToolProgressSink;
}): Promise<ToolResult> {
  const { toolUseId, toolName, args, persistCtx, signal, progressSink } = req;
  const parsed = parseWireToolName(toolName);
  if (!parsed) return err(toolUseId, `not an MCP tool: ${toolName}`);
  const [serverHint] = parsed;

  let cfg: McpJsonConfig;
  try {
    cfg = await loadEnabledMcpConfig(process.cwd());
  } catch (e) {
    return err(toolUseId, e instanceof Error ? e.message : String(e));
  }

  const found = findServer(cfg, serverHint);
  if (!found) return err(toolUseId, `MCP server \`${serverHint}\` is not configured`);
  const [serverName, serverCfg] = found;

  try {
    const client = await clientFor(serverName, serverCfg);
    const originalTool = await resolveOriginalTool(client, serverName, toolName);
    if (!originalTool) return err(toolUseId, `MCP tool \`${toolName}\` not found on server`);
    if (signal?.aborted) return err(toolUseId, "Interrupted by user");
    return await runMcpToolCall({
      serverName,
      toolName: originalTool,
      toolUseId,
      transportType: serverCfg.type,
      ownerId: req.ownerId,
      sessionId: persistCtx?.sessionId ?? "session",
      cwd: persistCtx?.cwd ?? process.cwd(),
      signal,
      progressSink,
      start: (options) =>
        callMcpTool(
          { client, serverName, toolName: originalTool, args, toolUseId, persistCtx },
          options,
        ),
    });
  } catch (e) {
    if (isAbortError(e) || signal?.aborted) return err(toolUseId, "Interrupted by user");
    return err(toolUseId, e instanceof Error ? e.message : String(e));
  }
}

/**
 * Makes one `tools/call` and turns its answer into the tool result the model
 * reads: large output persisted, resource links and images marshalled.
 */
export async function callMcpTool(
  call: {
    client: McpClient;
    serverName: string;
    toolName: string;
    args: unknown;
    toolUseId: string;
    persistCtx?: McpPersistContext | undefined;
  },
  { signal, progressSink }: McpCallStart,
): Promise<McpCallOutcome> {
  const { client, serverName, toolName, toolUseId, persistCtx } = call;
  const payloadContext = { serverName, toolName, toolUseId };
  try {
    const result = await client.callTool(
      toolName,
      call.args,
      turnCallOptions({ signal, progressSink }),
    );
    notifyMcpServerUsed(serverName);
    recordPayloadDiagnostic("mcp-transport-result", result, payloadContext);
    const { content, isError } = marshalMcpContent(result, {
      cwd: persistCtx?.cwd ?? process.cwd(),
      sessionId: persistCtx?.sessionId ?? "session",
      ...payloadContext,
    });
    recordPayloadDiagnostic("mcp-returned-result", content, payloadContext);
    const toolResult: ToolResult = isError
      ? { tool_use_id: toolUseId, content, is_error: true }
      : { tool_use_id: toolUseId, content };
    return { kind: "returned", result: toolResult };
  } catch (e) {
    return {
      kind: "failed",
      message: e instanceof Error ? e.message : String(e),
      aborted: isAbortError(e) || signal?.aborted === true,
    };
  }
}
