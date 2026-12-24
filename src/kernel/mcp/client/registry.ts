import { randomInt } from "node:crypto";
import {
  describeConnectionFailure,
  type McpConnectionFailure,
} from "@/kernel/mcp/client/failure.ts";
import { describeMcpError } from "@/kernel/mcp/oauth/errors.ts";
import { hasResourcesCapability } from "@/kernel/mcp/protocol/parse.ts";
import type {
  McpClient,
  McpConnectionHooks,
  McpServerConfig,
  McpServerInspection,
} from "@/kernel/mcp/protocol/types.ts";
import { UnauthorizedError } from "@/kernel/mcp/protocol/types.ts";
import {
  FIRST_DIAL_RETRY_DELAYS_MS,
  RECONNECT_DELAYS_MS,
  reconnectClock,
  reconnectsAfterDrop,
  retriesFirstDial,
} from "@/kernel/mcp/runtime/reconnect.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import { HttpTransport } from "@/kernel/mcp/transport/http.ts";
import { SseTransport } from "@/kernel/mcp/transport/sse.ts";
import { StdioTransport } from "@/kernel/mcp/transport/stdio.ts";
import { isTransientFailure } from "@/kernel/mcp/transport/transient-failure.ts";
import { WebSocketTransport } from "@/kernel/mcp/transport/websocket.ts";

type ClientSpawner = (
  name: string,
  config: McpServerConfig,
  hooks: McpConnectionHooks,
) => Promise<McpClient>;
export type McpConnectionStatus = "connected" | "failed" | "needs-auth" | "pending";
export interface McpServerStatusEntry {
  name: string;
  status: McpConnectionStatus;
}

const clients = new Map<string, Promise<McpClient>>();
/** The server name each live client was opened for, keyed the same way. */
const clientNames = new Map<string, string>();
/** Clients that finished connecting, so a caller can read them without awaiting. */
const openClients = new Map<string, McpClient>();
const serverStatuses = new Map<string, McpServerStatusEntry>();
/** What each failed server's connection reported, kept apart from where it stands. */
const serverFailures = new Map<string, McpConnectionFailure>();
/** Opaque numeric identities remain distinct after a restart and readable in stored notices. */
const connectingSpells = new Map<string, number>();
const CONNECTING_SPELL_LIMIT = 2 ** 48;
/** Status names owned by the main session, including plugin MCP names containing `:`. */
const sessionStatusNames = new Set<string>();
/** Session-scoped names of connected servers that advertised `capabilities.resources`. */
const resourceCapableSessionServers = new Set<string>();
/** Connections being dialed again in the background, each with what stops it. */
const redials = new Map<string, AbortController>();
let clientSpawnerOverride: ClientSpawner | null = null;
const SESSION_NAMESPACE = "session";
const sessionConnectionWatchers = new Set<() => void>();

/** One connection the registry keeps: the server it is for, and where it is filed. */
interface ConnectionTarget {
  key: string;
  name: string;
  config: McpServerConfig;
  statusName: string;
  sessionOwned: boolean;
}

/** How a connection is dialed again after a failure. */
interface RedialPlan {
  /** The wait before each attempt; there are as many attempts as waits. */
  delaysMs: readonly number[];
  /** Whether a failed attempt is worth another one. */
  keepsTrying: (error: unknown) => boolean;
}

/** A remote connection that ended on its own: every attempt is made, whatever the last one met. */
const AFTER_DROP: RedialPlan = { delaysMs: RECONNECT_DELAYS_MS, keepsTrying: () => true };

/** A remote server whose first connection failed in passing: tried again only while it keeps failing that way. */
const AFTER_FIRST_DIAL: RedialPlan = {
  delaysMs: FIRST_DIAL_RETRY_DELAYS_MS,
  keepsTrying: isTransientFailure,
};

/**
 * Watches the session's connections: one settling (open, refused, or waiting on
 * sign-in), ending on its own, being dialed again, or being dropped. Returns a
 * teardown.
 */
export function watchSessionConnections(watcher: () => void): () => void {
  sessionConnectionWatchers.add(watcher);
  return () => {
    sessionConnectionWatchers.delete(watcher);
  };
}

function announceSessionConnectionChange(): void {
  for (const watcher of [...sessionConnectionWatchers]) {
    try {
      watcher();
    } catch {
      // One watcher throwing must not cost the others the change.
    }
  }
}

function clearResourceCapable(statusName: string): void {
  resourceCapableSessionServers.delete(statusName);
}

function markResourceCapable(statusName: string, client: McpClient): void {
  if (!sessionStatusNames.has(statusName)) return;
  if (hasResourcesCapability(client.serverCapabilities())) {
    resourceCapableSessionServers.add(statusName);
  } else {
    resourceCapableSessionServers.delete(statusName);
  }
}

/**
 * Synchronous catalog gate for ListMcpResourcesTool / ReadMcpResourceTool /
 * ReadMcpResourceDirTool. True when at least one session MCP client is
 * connected and advertised `capabilities.resources`. DirectoryRead is a
 * call-time check, not an appearance gate.
 */
export function hasConnectedResourcesCapableMcpServer(): boolean {
  return resourceCapableSessionServers.size > 0;
}

function clientKey(name: string, config: McpServerConfig, namespace = SESSION_NAMESPACE): string {
  return `${namespace}:${name}-${JSON.stringify(config)}`;
}

function isSessionKey(key: string): boolean {
  return key.startsWith(`${SESSION_NAMESPACE}:`);
}

async function spawnClient(
  name: string,
  rawConfig: McpServerConfig,
  hooks: McpConnectionHooks,
): Promise<McpClient> {
  const config = expandServerEnvironment(rawConfig);
  if (clientSpawnerOverride) return clientSpawnerOverride(name, config, hooks);
  if (config.type === "http") return HttpTransport.create(name, config, hooks);
  if (config.type === "sse") return SseTransport.create(name, config, hooks);
  if (config.type === "ws") return WebSocketTransport.create(name, config, hooks);
  return StdioTransport.spawn(config, name, hooks);
}

export function setMcpClientSpawnerForTests(spawner: ClientSpawner | null): void {
  clientSpawnerOverride = spawner;
}

function recordStatus(
  statusName: string,
  status: McpConnectionStatus,
  failure?: McpConnectionFailure,
): void {
  if (status === "pending" && serverStatuses.get(statusName)?.status !== "pending") {
    connectingSpells.set(statusName, randomInt(1, CONNECTING_SPELL_LIMIT));
  }
  serverStatuses.set(statusName, { name: statusName, status });
  if (failure) serverFailures.set(statusName, failure);
  else serverFailures.delete(statusName);
}

/** Takes a connection out of the registry. A redial under way for it stops. */
function forgetConnection(key: string): void {
  clients.delete(key);
  openClients.delete(key);
  clientNames.delete(key);
  stopRedial(key);
}

function stopRedial(key: string): void {
  redials.get(key)?.abort();
  redials.delete(key);
}

function trackClient(target: ConnectionTarget): Promise<McpClient> {
  if (target.sessionOwned) sessionStatusNames.add(target.statusName);
  recordStatus(target.statusName, "pending");
  const tracked: Promise<McpClient> = dialOnce(target).then(
    (client) => adoptClient(target, tracked, client),
    (error: unknown) => {
      if (clients.get(target.key) === tracked) settleFirstDialFailure(target, error);
      throw error;
    },
  );
  return tracked;
}

/** One attempt to open a connection. Its end, whenever it comes, is reported for this very client. */
function dialOnce(target: ConnectionTarget): Promise<McpClient> {
  let opened: McpClient | null = null;
  const spawned = spawnClient(target.name, target.config, {
    onClosed: () => {
      if (opened !== null) releaseClosedClient(target, opened);
    },
  });
  return spawned.then((client) => {
    opened = client;
    return client;
  });
}

/** A connection that opened joins the registry, unless a newer one took its place meanwhile. */
function adoptClient(
  target: ConnectionTarget,
  tracked: Promise<McpClient>,
  client: McpClient,
): McpClient {
  if (clients.get(target.key) !== tracked) {
    client.close();
    return client;
  }
  redials.delete(target.key);
  recordStatus(target.statusName, "connected");
  markResourceCapable(target.statusName, client);
  openClients.set(target.key, client);
  if (target.sessionOwned) announceSessionConnectionChange();
  // It may have ended before it was filed here, when nothing could hear it yet.
  if (client.isClosed()) releaseClosedClient(target, client);
  return client;
}

/**
 * The first caller learns at once that the connection failed. A remote server
 * of the session's that failed in passing is then tried again in the
 * background, staying pending while that runs; any other failure settles here.
 */
function settleFirstDialFailure(target: ConnectionTarget, error: unknown): void {
  if (target.sessionOwned && retriesFirstDial(target.config) && isTransientFailure(error)) {
    redial(target, AFTER_FIRST_DIAL);
    return;
  }
  settleFailure(target, error);
}

function settleFailure(target: ConnectionTarget, error: unknown): void {
  if (error instanceof UnauthorizedError) {
    recordStatus(target.statusName, "needs-auth");
  } else {
    const failure = describeConnectionFailure(target.name, error, target.config);
    recordStatus(target.statusName, "failed", failure);
  }
  clearResourceCapable(target.statusName);
  if (target.sessionOwned) announceSessionConnectionChange();
}

/**
 * A connection that ended on its own. One closed on purpose was already taken
 * out by whoever closed it, and one a newer connection replaced is left alone.
 * A remote connection of the session's is dialed again, and what it served is
 * still offered while that runs; any other leaves the registry at once, so
 * nothing goes on offering what it served.
 */
function releaseClosedClient(target: ConnectionTarget, client: McpClient): void {
  if (openClients.get(target.key) !== client) return;
  openClients.delete(target.key);
  clearResourceCapable(target.statusName);
  if (target.sessionOwned && reconnectsAfterDrop(target.config)) {
    redial(target, AFTER_DROP);
    return;
  }
  forgetConnection(target.key);
  recordStatus(target.statusName, "failed");
  if (target.sessionOwned) announceSessionConnectionChange();
}

/**
 * Dials a connection again in the background. Until an attempt opens it or the
 * last one fails, the server stays pending, and whoever asks for it waits on
 * that outcome instead of dialing on their own. Dropping the connection stops it.
 */
function redial(target: ConnectionTarget, plan: RedialPlan): void {
  stopRedial(target.key);
  const stop = new AbortController();
  redials.set(target.key, stop);
  recordStatus(target.statusName, "pending");
  const tracked: Promise<McpClient> = attemptInTurn(target, plan, stop.signal).then(
    (client) => adoptClient(target, tracked, client),
    (error: unknown) => {
      if (clients.get(target.key) === tracked) {
        forgetConnection(target.key);
        settleFailure(target, error);
      }
      throw error;
    },
  );
  // Nobody may be waiting on it; how it ended is recorded above.
  tracked.catch(() => {});
  clients.set(target.key, tracked);
  if (target.sessionOwned) announceSessionConnectionChange();
}

async function attemptInTurn(
  target: ConnectionTarget,
  plan: RedialPlan,
  signal: AbortSignal,
): Promise<McpClient> {
  const lastAttempt = plan.delaysMs.length - 1;
  for (const [attempt, delayMs] of plan.delaysMs.entries()) {
    if (delayMs > 0) await reconnectClock().wait(delayMs, signal);
    if (signal.aborted) break;
    try {
      return await dialOnce(target);
    } catch (error) {
      if (attempt === lastAttempt || !plan.keepsTrying(error)) throw error;
    }
  }
  throw new Error(`MCP \`${target.name}\` stopped reconnecting: the connection was closed`);
}

/**
 * The client a cached entry settles on, or null to look again because it ended
 * or a newer entry took its place. One dropped on purpose while it was awaited
 * is handed over closed, so its caller fails instead of dialing it back.
 */
async function resolveCachedClient(
  key: string,
  tracked: Promise<McpClient>,
  statusName?: string,
): Promise<McpClient | null> {
  try {
    const client = await tracked;
    if (!client.isClosed()) return client;
    const current = clients.get(key);
    if (current === undefined) return client;
    if (current !== tracked) return null;
    forgetConnection(key);
    if (statusName) clearResourceCapable(statusName);
    return null;
  } catch (error) {
    if (clients.get(key) === tracked) {
      forgetConnection(key);
      if (statusName) clearResourceCapable(statusName);
    }
    throw error;
  }
}

async function closeClient(tracked: Promise<McpClient>): Promise<void> {
  try {
    const client = await tracked;
    client.close();
  } catch {}
}

async function clientForKey(
  namespace: string,
  name: string,
  config: McpServerConfig,
  statusName = name,
): Promise<McpClient> {
  const key = clientKey(name, config, namespace);
  while (true) {
    const cached = clients.get(key);
    if (cached) {
      const client = await resolveCachedClient(key, cached, statusName);
      if (client) return client;
      continue;
    }
    const tracked = trackClient({
      key,
      name,
      config,
      statusName,
      sessionOwned: namespace === SESSION_NAMESPACE,
    });
    clients.set(key, tracked);
    clientNames.set(key, name);
    const client = await resolveCachedClient(key, tracked, statusName);
    if (client) return client;
  }
}

export async function clientFor(name: string, config: McpServerConfig): Promise<McpClient> {
  return clientForKey(SESSION_NAMESPACE, name, config);
}

/** The session's open connection to a server, or null when none is open. Never connects. */
export function openSessionClient(name: string, config: McpServerConfig): McpClient | null {
  const client = openClients.get(clientKey(name, config));
  return client === undefined || client.isClosed() ? null : client;
}

/**
 * Whether the session's connection to a server is being dialed again in the
 * background. What it last offered still stands while that runs.
 */
export function isSessionClientRedialing(name: string, config: McpServerConfig): boolean {
  return redials.has(clientKey(name, config));
}

export async function clientForNamespace(
  namespace: string,
  name: string,
  config: McpServerConfig,
): Promise<McpClient> {
  return clientForKey(namespace, name, config, `${namespace}:${name}`);
}

export async function dropClient(name: string, config: McpServerConfig): Promise<void> {
  const key = clientKey(name, config);
  const existing = clients.get(key);
  if (!existing) return;
  forgetConnection(key);
  serverStatuses.delete(name);
  serverFailures.delete(name);
  sessionStatusNames.delete(name);
  clearResourceCapable(name);
  announceSessionConnectionChange();
  await closeClient(existing);
}

export async function dropClientsForNamespace(namespace: string): Promise<void> {
  const prefix = `${namespace}:`;
  const existing: Promise<McpClient>[] = [];
  for (const [key, tracked] of clients.entries()) {
    if (!key.startsWith(prefix)) continue;
    forgetConnection(key);
    existing.push(tracked);
  }
  for (const name of serverStatuses.keys()) {
    if (name.startsWith(prefix)) {
      serverStatuses.delete(name);
      serverFailures.delete(name);
      clearResourceCapable(name);
    }
  }
  await Promise.all(existing.map(closeClient));
}

export function mcpServerStatuses(names: string[]): McpServerStatusEntry[] {
  return names.map((name) => serverStatuses.get(name) ?? { name, status: "pending" });
}

/**
 * Every client that is open, with the server name it was opened for. A client
 * still connecting is left out: a caller asking now wants what it can use now.
 */
export function listConnectedClients(): { name: string; client: McpClient }[] {
  const open: { name: string; client: McpClient }[] = [];
  for (const [key, client] of openClients.entries()) {
    if (!clients.has(key) || client.isClosed()) continue;
    open.push({ name: clientNames.get(key) ?? key, client });
  }
  return open;
}

/**
 * Tells every connected server something changed on our side. Notifications
 * carry no id and get no reply, so this neither waits nor reports — a server
 * that has gone away simply does not hear it.
 */
export function announceToConnected(method: string, params: unknown): void {
  for (const tracked of clients.values()) {
    void tracked
      .then((client) => {
        if (!client.isClosed()) client.announce(method, params);
      })
      .catch(() => {});
  }
}

export function hasPendingMcpServers(): boolean {
  return [...sessionStatusNames].some((name) => serverStatuses.get(name)?.status === "pending");
}

/**
 * Where each of the session's servers stands, ordered by name. Only reads: it
 * opens, closes and records nothing.
 */
export function sessionServerStatuses(): McpServerStatusEntry[] {
  return [...sessionStatusNames]
    .sort()
    .map((name) => serverStatuses.get(name) ?? { name, status: "pending" });
}

/**
 * What a failed server's connection reported, for telling the model why. Only
 * reads. A server that has not failed has none.
 */
export function serverConnectionFailure(name: string): McpConnectionFailure | null {
  return serverStatuses.get(name)?.status === "failed" ? (serverFailures.get(name) ?? null) : null;
}

/**
 * The identity of a server's current stretch of connecting, or null when it
 * is not connecting. Only reads.
 */
export function connectingSpell(name: string): number | null {
  return serverStatuses.get(name)?.status === "pending"
    ? (connectingSpells.get(name) ?? null)
    : null;
}

export async function keepOnlyClients(
  active: { name: string; config: McpServerConfig }[],
): Promise<void> {
  const activeKeys = new Set(active.map((a) => clientKey(a.name, a.config)));
  const toClose: Promise<McpClient>[] = [];
  const activeNames = new Set(active.map((a) => a.name));
  let changed = false;
  for (const name of sessionStatusNames) {
    if (!activeNames.has(name)) {
      serverStatuses.delete(name);
      serverFailures.delete(name);
      sessionStatusNames.delete(name);
      clearResourceCapable(name);
      changed = true;
    }
  }
  for (const [key, tracked] of clients.entries()) {
    if (!isSessionKey(key)) continue;
    if (!activeKeys.has(key)) {
      forgetConnection(key);
      toClose.push(tracked);
      changed = true;
    }
  }
  if (changed) announceSessionConnectionChange();
  await Promise.all(toClose.map(closeClient));
}

export async function closeAllClients(): Promise<void> {
  const existing = [...clients.values()];
  for (const key of [...clients.keys()]) forgetConnection(key);
  serverStatuses.clear();
  serverFailures.clear();
  connectingSpells.clear();
  sessionStatusNames.clear();
  resourceCapableSessionServers.clear();
  announceSessionConnectionChange();
  await Promise.all(existing.map(closeClient));
}

export const MCP_DISABLED_INSPECTION: McpServerInspection = {
  status: "disabled",
  statusText: "◯ disabled",
  tools: [],
  error: null,
};

export const MCP_PENDING_INSPECTION: McpServerInspection = {
  status: "pending",
  statusText: "◯ connecting…",
  tools: [],
  error: null,
};

/** How long a health check waits for a connected server's tool list. */
export const MCP_HEALTH_TOOLS_TIMEOUT_MS = 5000;

export interface McpInspectionOptions {
  /** Cut the tool listing short after this long; absent, wait for it. */
  toolsTimeoutMs?: number;
  /**
   * Connect under this name space instead of the session's: nothing the session has open is
   * reused, and the caller closes what was opened with `dropClientsForNamespace`.
   */
  namespace?: string;
  /** Called once the server is connected, before its tools are listed. */
  onConnected?: () => void;
}

/**
 * A server's state as the panels and reports show it: the one health check every
 * surface runs. Its diagnostics are scrubbed of the server's credentials here,
 * before anything keeps or displays them.
 */
export async function inspectServer(
  name: string,
  config: McpServerConfig,
  options?: McpInspectionOptions,
): Promise<McpServerInspection> {
  let client: McpClient;
  try {
    client =
      options?.namespace === undefined
        ? await clientFor(name, config)
        : await clientForNamespace(options.namespace, name, config);
  } catch (e) {
    return unreachable(name, e, config);
  }
  options?.onConnected?.();
  const instructions = client.serverInstructions() ?? undefined;
  const described = instructions ? { instructions } : {};
  if (!client.serverCapabilities()?.tools) {
    return { status: "connected", statusText: "✔ connected", tools: [], error: null, ...described };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = client.listTools();
    const tools =
      options?.toolsTimeoutMs === undefined
        ? await pending
        : await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => reject(new Error("MCP tools/list health check timed out")),
                options.toolsTimeoutMs,
              );
            }),
          ]);
    return { status: "connected", statusText: "✔ connected", tools, error: null, ...described };
  } catch (e) {
    if (e instanceof UnauthorizedError) return unreachable(name, e, config);
    return {
      status: "connected",
      statusText: "✔ connected",
      tools: [],
      toolsError: true,
      error: describeMcpError(name, e, config),
      ...described,
    };
  } finally {
    clearTimeout(timer);
  }
}

function unreachable(name: string, e: unknown, config: McpServerConfig): McpServerInspection {
  if (e instanceof UnauthorizedError) {
    return {
      status: "needs-auth",
      statusText: "△ needs authentication",
      tools: [],
      error: describeMcpError(name, e, config),
      authChallenge: e.challenge,
    };
  }
  return {
    status: "failed",
    statusText: "✘ failed",
    tools: [],
    error: describeMcpError(name, e, config),
  };
}
