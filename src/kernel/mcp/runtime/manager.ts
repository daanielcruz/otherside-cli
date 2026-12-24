import {
  buildDynamicMcpAuthTools,
  isMcpAuthToolName,
  mcpAuthenticationCompleteResult,
} from "@/kernel/mcp/auth/dynamic-tools.ts";
import { runMcpToolCall } from "@/kernel/mcp/client/call-runner.ts";
import { callMcpTool, dispatchMcp } from "@/kernel/mcp/client/dispatch.ts";
import {
  type McpInstructionBlock,
  setMcpInstructionBlocks,
} from "@/kernel/mcp/client/instructions.ts";
import {
  clientFor,
  clientForNamespace,
  dropClient,
  dropClientsForNamespace,
  isSessionClientRedialing,
  keepOnlyClients,
  mcpServerStatuses,
  openSessionClient,
} from "@/kernel/mcp/client/registry.ts";
import { loadEnabledMcpConfig, loadFlagMcpServers } from "@/kernel/mcp/config.ts";
import { formatMcpToolLabel, type McpCallIdentity } from "@/kernel/mcp/protocol/tool-label.ts";
import {
  type McpClient,
  type McpJsonConfig,
  type McpServerConfig,
  type McpToolInfo,
  UnauthorizedError,
} from "@/kernel/mcp/protocol/types.ts";
import { parseWireToolName, wireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import type { ToolHandler, ToolRenderHooks } from "@/kernel/std/tool-contract.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface McpRuntime {
  handlers: ToolHandler[];
  instructions: McpInstructionBlock[];
}

export interface NamespacedMcpRuntime extends McpRuntime {
  failures: { server: string; error: string }[];
  close(): Promise<void>;
}

export interface McpConnectivityReport {
  connected: string[];
  failed: { server: string; error: string }[];
  needsAuth: { server: string; error: string }[];
}

/**
 * Where the MCP tools offered to the model are kept. Registering a name that is
 * already there replaces it where it stands, so the order the model saw holds.
 */
export interface ToolRegistryPort {
  register: (handler: ToolHandler) => void;
  registerWithNamespace: (namespace: `mcp:${string}`, handler: ToolHandler) => void;
  unregister: (name: string) => void;
}

let toolRegistry: ToolRegistryPort | null = null;

export function setMcpToolRegistry(port: ToolRegistryPort): void {
  toolRegistry = port;
}

/** The MCP tool names this module has published to the registry. */
const registeredMcpToolNames = new Set<string>();

export async function loadMcpToolHandlers(cwd: string = process.cwd()): Promise<ToolHandler[]> {
  return (await loadMcpRuntime(cwd)).handlers;
}

export function getMcpServerStatuses(names: string[]): ReturnType<typeof mcpServerStatuses> {
  return mcpServerStatuses(names);
}

export async function loadMcpRuntime(cwd: string = process.cwd()): Promise<McpRuntime> {
  const cfg = await safeLoadConfig(cwd);
  return buildMcpRuntime(cfg.mcpServers);
}

// Connect first; only expose OAuth stubs when the server actually returned
// needs-auth. Credential-less HTTP that fails for any other reason (wrong
// endpoint, JSON-RPC plugin, dead local port) must not advertise authenticate.
export async function buildMcpRuntime(
  servers: Record<string, McpServerConfig>,
): Promise<McpRuntime> {
  await connectServers(servers);
  return (await readOpenServers(servers)).runtime;
}

async function connectServers(servers: Record<string, McpServerConfig>): Promise<void> {
  for (const serverName of Object.keys(servers).sort()) {
    const serverCfg = servers[serverName];
    // A server being dialed again announces its own outcome. Waiting on it here
    // would hold back every other change to the catalog until it settles.
    if (!serverCfg || isSessionClientRedialing(serverName, serverCfg)) continue;
    try {
      await clientFor(serverName, serverCfg);
    } catch {
      // The registry keeps why it did not connect; the runtime reads it from there.
    }
  }
}

/** What one server offers the model: its tools, and the instructions it gave. */
interface ServerOffer {
  handlers: ToolHandler[];
  instructionText: string | null;
}

/** The catalog read from the connections, with what each server put into it. */
interface CatalogReading {
  runtime: McpRuntime;
  offers: ReadonlyMap<string, ServerOffer>;
}

/**
 * What each server offered at the last publication. A server that cannot be
 * asked right now — being dialed again after a drop, or failing to list — goes
 * on offering this, so its tools do not leave and come back with every hiccup.
 */
let publishedOffers: ReadonlyMap<string, ServerOffer> = new Map();

/** A sign-in call can arrive after reconnecting replaced it with the server's tools. */
export function resolveCompletedMcpAuthentication(call: ToolCall): ToolResult | null {
  if (!isMcpAuthToolName(call.name)) return null;
  for (const [serverName, offer] of publishedOffers) {
    const matches =
      call.name === wireToolName(serverName, "authenticate") ||
      call.name === wireToolName(serverName, "complete_authentication");
    if (!matches || mcpServerStatuses([serverName])[0]?.status !== "connected") continue;
    return mcpAuthenticationCompleteResult(
      call,
      serverName,
      offer.handlers.map((handler) => handler.schema.name),
    );
  }
  return null;
}

/**
 * The catalog the session's open connections offer right now. It never
 * connects: a server with no open connection offers what it last offered while
 * it is dialed again, and otherwise only its sign-in tools, and only when its
 * last attempt was refused for want of authentication.
 */
async function readOpenServers(servers: Record<string, McpServerConfig>): Promise<CatalogReading> {
  const handlers: ToolHandler[] = [];
  const instructions: McpInstructionBlock[] = [];
  const needsAuth: Record<string, McpServerConfig> = {};
  const offers = new Map<string, ServerOffer>();
  for (const serverName of Object.keys(servers).sort()) {
    const serverCfg = servers[serverName];
    if (!serverCfg) continue;
    const collected = await collectOpenServer(
      serverName,
      serverCfg,
      publishedOffers.get(serverName),
    );
    if (collected.kind === "offering") {
      offers.set(serverName, collected.offer);
      const { instructionText } = collected.offer;
      if (instructionText) instructions.push({ server: serverName, text: instructionText });
      for (const handler of collected.offer.handlers) handlers.push(handler);
      continue;
    }
    if (collected.kind === "needs-auth") needsAuth[serverName] = serverCfg;
  }
  for (const handler of buildDynamicMcpAuthTools(needsAuth, refreshAuthenticatedMcpServer)) {
    handlers.push(handler);
  }
  return { runtime: { handlers, instructions }, offers };
}

export async function loadNamespacedMcpRuntime(options: {
  namespace: string;
  servers: Record<string, McpServerConfig>;
}): Promise<NamespacedMcpRuntime> {
  const handlers: ToolHandler[] = [];
  const instructions: McpInstructionBlock[] = [];
  const failures: { server: string; error: string }[] = [];
  const { namespace, servers } = options;
  for (const serverName of Object.keys(servers).sort()) {
    const serverCfg = servers[serverName];
    if (!serverCfg) continue;
    try {
      const client = await clientForNamespace(namespace, serverName, serverCfg);
      const instructionText = client.serverInstructions();
      const tools = await client.listTools();
      if (instructionText) instructions.push({ server: serverName, text: instructionText });
      for (const tool of tools)
        handlers.push(
          makeClientBoundHandler({ serverName, tool, client, transportType: serverCfg.type }),
        );
    } catch (error) {
      failures.push({
        server: serverName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    handlers,
    instructions,
    failures,
    close: () => dropClientsForNamespace(namespace),
  };
}

async function safeLoadConfig(cwd: string): Promise<McpJsonConfig> {
  let config: McpJsonConfig;
  try {
    config = await loadEnabledMcpConfig(cwd);
  } catch {
    config = { mcpServers: {} };
  }
  // Fold in --mcp-config flag servers (local scope, trust-exempt) so the
  // interactive path honors them like the print path does. A malformed entry
  // drops only the flag servers; the project chain already loaded stays intact.
  try {
    const flagServers = loadFlagMcpServers(cwd);
    if (Object.keys(flagServers).length > 0) {
      config = { ...config, mcpServers: { ...config.mcpServers, ...flagServers } };
    }
  } catch {
    // Flag servers unavailable; keep the project-chain config unchanged.
  }
  return config;
}

type CollectedServer =
  | { kind: "offering"; offer: ServerOffer }
  | { kind: "needs-auth" }
  | { kind: "unavailable" };

async function collectOpenServer(
  serverName: string,
  serverCfg: McpServerConfig,
  previous: ServerOffer | undefined,
): Promise<CollectedServer> {
  const client = openSessionClient(serverName, serverCfg);
  if (client === null) {
    if (previous !== undefined && isSessionClientRedialing(serverName, serverCfg)) {
      return { kind: "offering", offer: previous };
    }
    const status = mcpServerStatuses([serverName])[0]?.status;
    return { kind: status === "needs-auth" ? "needs-auth" : "unavailable" };
  }
  try {
    const tools = await client.listTools();
    return {
      kind: "offering",
      offer: {
        instructionText: client.serverInstructions(),
        handlers: tools.map((tool) => makeHandler({ serverName, tool })),
      },
    };
  } catch (error) {
    // A listing that failed — for want of sign-in or otherwise — says nothing
    // about what the server offers, so what it offered last still stands.
    if (previous !== undefined) return { kind: "offering", offer: previous };
    return { kind: error instanceof UnauthorizedError ? "needs-auth" : "unavailable" };
  }
}

async function refreshAuthenticatedMcpServer(options: {
  serverName: string;
  config: McpServerConfig;
  cwd: string;
}): Promise<void> {
  await dropClient(options.serverName, options.config);
  await refreshMcpTools(options.cwd);
}

/**
 * Reconciles the session's connections with the configuration — closing what
 * is no longer configured, connecting every configured server — then publishes
 * the tools they offer.
 */
export function refreshMcpTools(cwd: string = process.cwd()): Promise<void> {
  return inCatalogOrder(async () => {
    const { mcpServers } = await safeLoadConfig(cwd);
    const activeServers = Object.entries(mcpServers)
      .filter(([_, config]) => !!config)
      .map(([name, config]) => ({ name, config: config! }));
    await keepOnlyClients(activeServers);
    await connectServers(mcpServers);
    publishCatalog(await readOpenServers(mcpServers));
  });
}

/**
 * Publishes the tools the session's open connections offer now, without
 * connecting anything. This is what a connection opening, ending, or reporting
 * a changed tool list leads to, whichever path opened or ended it.
 */
export function syncMcpTools(cwd: string = process.cwd()): Promise<void> {
  return inCatalogOrder(async () => {
    const { mcpServers } = await safeLoadConfig(cwd);
    publishCatalog(await readOpenServers(mcpServers));
  });
}

let lastCatalogChange: Promise<void> = Promise.resolve();

/**
 * Catalog changes run one at a time in the order they were asked for, each from
 * the connections as they stand when it runs, so an earlier one never
 * publishes over a later one.
 */
function inCatalogOrder(change: () => Promise<void>): Promise<void> {
  const run = lastCatalogChange.then(change);
  lastCatalogChange = run.catch(() => {});
  return run;
}

function publishCatalog(reading: CatalogReading): void {
  publishedOffers = reading.offers;
  publishMcpRuntime(reading.runtime);
}

/**
 * Brings the registry to `runtime`. A tool that stays keeps its place and a new
 * one joins at the end, so a change never reorders what the model was already
 * offered; a tool no longer offered leaves.
 */
function publishMcpRuntime(runtime: McpRuntime): void {
  const reg = toolRegistry;
  if (!reg) return;
  const offered = new Set(runtime.handlers.map((handler) => handler.schema.name));
  for (const name of registeredMcpToolNames) {
    if (offered.has(name)) continue;
    reg.unregister(name);
    registeredMcpToolNames.delete(name);
  }
  for (const handler of runtime.handlers) {
    const parsed = parseWireToolName(handler.schema.name);
    if (parsed) {
      reg.registerWithNamespace(`mcp:${parsed[0]}`, handler);
    } else {
      reg.register(handler);
    }
    registeredMcpToolNames.add(handler.schema.name);
  }
  setMcpInstructionBlocks(runtime.instructions);
}

export async function probeMcpConnectivity(
  cwd: string = process.cwd(),
): Promise<McpConnectivityReport> {
  const report: McpConnectivityReport = { connected: [], failed: [], needsAuth: [] };
  const cfg = await safeLoadConfig(cwd);
  const names = Object.keys(cfg.mcpServers).sort();
  const { inspectServer } = await import("@/kernel/mcp/client/registry.ts");
  await Promise.all(
    names.map(async (serverName) => {
      const serverCfg = cfg.mcpServers[serverName];
      if (!serverCfg) return;
      const inspection = await inspectServer(serverName, serverCfg);
      if (inspection.status === "connected") report.connected.push(serverName);
      else if (inspection.status === "needs-auth") {
        report.needsAuth.push({ server: serverName, error: inspection.error ?? "needs auth" });
      } else if (inspection.status === "failed") {
        report.failed.push({ server: serverName, error: inspection.error ?? "connection failed" });
      }
    }),
  );
  return report;
}

function makeHandler(options: { serverName: string; tool: McpToolInfo }): ToolHandler {
  const { serverName, tool } = options;
  const name = wireToolName(serverName, tool.name);
  const description = mcpToolDescription(tool);
  return {
    schema: { name, description, inputSchema: tool.inputSchema },
    render: makeMcpRenderHooks(serverName, tool),
    isConcurrencySafe: tool.readOnlyHint === true,
    async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
      return dispatchMcp({
        toolUseId: call.id,
        toolName: call.name,
        args: call.input ?? {},
        persistCtx: { cwd: ctx.cwd, sessionId: ctx.sessionId },
        ownerId: ctx.agentOwnerId,
        ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
        ...(ctx.progressSink ? { progressSink: ctx.progressSink } : {}),
      });
    },
  };
}

function makeClientBoundHandler(options: {
  serverName: string;
  tool: McpToolInfo;
  client: McpClient;
  transportType: string | undefined;
}): ToolHandler {
  const { serverName, tool, client, transportType } = options;
  const name = wireToolName(serverName, tool.name);
  return {
    schema: {
      name,
      description: mcpToolDescription(tool),
      inputSchema: tool.inputSchema,
    },
    render: makeMcpRenderHooks(serverName, tool),
    isConcurrencySafe: tool.readOnlyHint === true,
    async run(call: ToolCall, ctx: RequestContext): Promise<ToolResult> {
      if (ctx.abortSignal?.aborted) {
        return { tool_use_id: call.id, content: "Interrupted by user", is_error: true };
      }
      return runMcpToolCall({
        serverName,
        toolName: tool.name,
        toolUseId: call.id,
        transportType,
        ownerId: ctx.agentOwnerId,
        sessionId: ctx.sessionId,
        cwd: ctx.cwd,
        signal: ctx.abortSignal,
        progressSink: ctx.progressSink,
        start: (start) =>
          callMcpTool(
            {
              client,
              serverName,
              toolName: tool.name,
              args: call.input ?? {},
              toolUseId: call.id,
              persistCtx: { cwd: ctx.cwd, sessionId: ctx.sessionId },
            },
            start,
          ),
      });
    },
  };
}

// Wire cap for an MCP tool's schema description (2048 chars, surrogate-safe
// slice, "… [truncated]" marker). The tool's own description goes out
// verbatim below the cap — server attribution lives in the wire name, never
// prepended here — and an empty description stays empty.
const MCP_TOOL_DESCRIPTION_MAX_CHARS = 2048;

export function mcpToolDescription(tool: Pick<McpToolInfo, "description">): string {
  const description = tool.description;
  if (description.length <= MCP_TOOL_DESCRIPTION_MAX_CHARS) return description;
  let head = description.slice(0, MCP_TOOL_DESCRIPTION_MAX_CHARS);
  const last = head.charCodeAt(head.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return `${head}… [truncated]`;
}

export function makeMcpRenderHooks(
  serverName: string,
  tool: Pick<McpToolInfo, "name" | "title" | "description">,
): ToolRenderHooks {
  const identity = mcpCallIdentityOf(serverName, tool);
  return {
    userFacingLabel: () => formatMcpToolLabel(identity),
    // The tool's own description, unprefixed — the permission prompt shows it
    // under the header line; the server attribution already lives in the label.
    userFacingDescription: () => tool.description,
    summarizeArgs: (input) => mcpArgsSummary(input),
    formatResult: (text) => text.replace(MCP_IMAGE_PLACEHOLDER_RE, "[Image]"),
  };
}

/**
 * Identity by wire name for every tool this process has built a handler for.
 * Keyed on the wire name because that is all a recorded call carries. Entries
 * outlive their server on purpose: a server that drops mid-session should not
 * take the naming of the calls it already served with it.
 */
const identityByWireName = new Map<string, McpCallIdentity>();

function mcpCallIdentityOf(
  serverName: string,
  tool: Pick<McpToolInfo, "name" | "title">,
): McpCallIdentity {
  const identity: McpCallIdentity = { server: serverName, tool: tool.title || tool.name };
  identityByWireName.set(wireToolName(serverName, tool.name), identity);
  return identity;
}

/** The identity to record with a call, or null when no server here declared it. */
export function mcpCallIdentity(wireName: string): McpCallIdentity | null {
  return identityByWireName.get(wireName) ?? null;
}

const MCP_IMAGE_PLACEHOLDER_RE = /\[image:[^\]]*\]/g;

function mcpArgsSummary(input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const entries = Object.entries(input as Record<string, unknown>);
  if (entries.length === 0) return "";
  return entries
    .map(([key, value]) => {
      const rendered = JSON.stringify(value) ?? String(value);
      return `${key}: ${rendered}`;
    })
    .join(", ");
}
