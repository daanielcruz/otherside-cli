import * as providers from "@/engine/providers/registry.ts";
import { loadableToolNames } from "@/engine/tools/builtins/mcp/toolsearch.ts";
import {
  connectingSpell,
  getMcpInstructionBlocks,
  isMcpToolName,
  type McpServerStatusEntry,
  serverConnectionFailure,
  sessionServerStatuses,
} from "@/kernel/mcp/index.ts";
import type {
  ConnectingServer,
  FailedServer,
  ServerInstruction,
} from "@/kernel/std/types/availability-notice.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { CurrentAvailability, LoadableTools, ServerStanding } from "./types.ts";

const TOOL_SEARCH_TOOL_NAME = "ToolSearch";

/**
 * Tools whose work ToolSearch does on its own: it waits for servers that are
 * still connecting, so the wait tool is never announced as one to load.
 */
const COVERED_BY_SEARCH: ReadonlySet<string> = new Set(["WaitForMcpServers"]);

/**
 * What the main conversation can load and must know about the session's
 * servers. Tools and servers are announced only where the provider announces
 * loadable tools and the request declares ToolSearch to load them; server
 * instructions always are.
 */
export function sessionAvailability(
  ctx: RequestContext,
  declaredNames: readonly string[],
): CurrentAvailability {
  const statuses = sessionServerStatuses();
  const instructions = ctx.sessionMcpInstructions ?? connectedInstructions(statuses);
  if (!announcesTools(ctx, declaredNames)) return { instructions };
  return {
    tools: loadableTools(ctx, declaredNames),
    servers: serverStanding(statuses),
    instructions,
  };
}

/**
 * What an agent can load with its own ToolSearch. Its server connections and
 * instructions are the session's to announce, so they are left out; a tool
 * declared outright for it is never announced as loadable.
 */
export function agentAvailability(
  ctx: RequestContext,
  declaredNames: readonly string[],
  declaredOutright: ReadonlySet<string>,
): CurrentAvailability {
  if (!announcesTools(ctx, declaredNames)) return {};
  const tools = loadableTools(ctx, declaredNames);
  return {
    tools: { ...tools, server: tools.server.filter((name) => !declaredOutright.has(name)) },
  };
}

function announcesTools(ctx: RequestContext, declaredNames: readonly string[]): boolean {
  const overrides = providers.get(ctx.provider).deferredOverrides();
  return overrides.emitDeferredReminder && declaredNames.includes(TOOL_SEARCH_TOOL_NAME);
}

function loadableTools(ctx: RequestContext, declaredNames: readonly string[]): LoadableTools {
  const scope = { ...ctx, declaredToolNames: new Set(declaredNames) };
  const loadable = loadableToolNames(scope).filter((name) => !COVERED_BY_SEARCH.has(name));
  return {
    builtin: loadable.filter((name) => !isMcpToolName(name)),
    server: loadable.filter(isMcpToolName).sort(),
  };
}

/**
 * The session's servers that are connecting or failed, with what a failed one
 * reported. A server still connecting is named with which spell of connecting
 * it is in, never timed, so the same standing always reads the same.
 */
function serverStanding(statuses: readonly McpServerStatusEntry[]): ServerStanding {
  return {
    connecting: statuses.filter((entry) => entry.status === "pending").map(connectingServer),
    failed: statuses.filter((entry) => entry.status === "failed").map(failedServer),
  };
}

function connectingServer(entry: McpServerStatusEntry): ConnectingServer {
  const spell = connectingSpell(entry.name);
  return { name: entry.name, ...(spell !== null ? { spell } : {}) };
}

function failedServer(entry: McpServerStatusEntry): FailedServer {
  const failure = serverConnectionFailure(entry.name);
  return {
    name: entry.name,
    ...(failure?.code ? { code: failure.code } : {}),
    ...(failure?.message ? { error: failure.message } : {}),
  };
}

/**
 * Instructions of the servers that are connected now. One that is connecting
 * again or failed no longer speaks for its tools, so its instructions stop
 * applying until it is back.
 */
function connectedInstructions(
  statuses: readonly McpServerStatusEntry[],
): readonly ServerInstruction[] {
  const connected = new Set(
    statuses.filter((entry) => entry.status === "connected").map((entry) => entry.name),
  );
  return getMcpInstructionBlocks().filter((block) => connected.has(block.server));
}
