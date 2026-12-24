import { refreshWithLock, tokenBoundToServer } from "@/kernel/mcp/oauth/credentials.ts";
import { parseWwwAuthenticate } from "@/kernel/mcp/oauth/discovery.ts";
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  effectiveMcpTimeoutMs,
  PROTOCOL_VERSION,
} from "@/kernel/mcp/protocol/constants.ts";
import {
  isInboundNotice,
  isInboundRequest,
  replyToInbound,
} from "@/kernel/mcp/protocol/inbound.ts";
import { parseInstructions, parseServerCapabilities } from "@/kernel/mcp/protocol/parse.ts";
import type { RequestDeadline, RequestOptions } from "@/kernel/mcp/protocol/request-deadline.ts";
import { announceCancelled, mcpRequestSignal } from "@/kernel/mcp/protocol/request-signal.ts";
import { type ToolCallLimits, toolCallLimits } from "@/kernel/mcp/protocol/tool-call-budget.ts";
import {
  type HttpServerConfig,
  type JsonRpcResponse,
  type McpCallToolOptions,
  type McpClient,
  type McpConnectionHooks,
  type McpDirectoryListPage,
  McpHttpError,
  type McpPromptInfo,
  type McpResourceInfo,
  McpRpcError,
  type McpServerCapabilities,
  type McpToolInfo,
  UNOBSERVED_CONNECTION,
} from "@/kernel/mcp/protocol/types.ts";
import {
  LISTEN_REOPEN_ATTEMPTS,
  listenReopenDelayMs,
  reconnectClock,
} from "@/kernel/mcp/runtime/reconnect.ts";
import { clientCapabilities } from "@/kernel/mcp/transport/capabilities.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { type FetchFn, fetchFollowingRedirects } from "@/kernel/std/fetch-redirects.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { parseSse, type SseEvent } from "@/kernel/std/stream/sse.ts";
import { clipWellFormed } from "@/kernel/std/text/text.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { buildHeaders, credentialRedirectRule, hasManualAuthHeader } from "./headers.ts";
import { NoticeIntake } from "./notice-intake.ts";
import {
  callToolVia,
  getPromptVia,
  listDirectoryPageVia,
  listPromptsVia,
  listResourcesVia,
  listToolsVia,
  readResourceVia,
} from "./rpc-methods.ts";
import { ServerToolList } from "./tool-list.ts";
import { TransientFailureStreak } from "./transient-failure.ts";
import { unauthorizedError } from "./unauthorized.ts";

const UNAUTHORIZED = 401;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const FIRST_SERVER_FAILURE = 500;

/** A listening stream held at least this long worked: its next drop starts the waits over. */
const LISTEN_HELD_MS = 10_000;

/** What one request's attempts share: what ends each, and what hears the server still at it. */
interface Exchange {
  signal(): AbortSignal;
  /** The reply's stream carried something, keep-alives included. */
  alive(): void;
}

/** What asking for the server's own stream of messages came to. */
type ListeningStream =
  | { kind: "open"; body: ReadableStream<Uint8Array> }
  /** The server offers no such stream; it is still reachable for requests. */
  | { kind: "declined" }
  /** The server no longer knows this session. */
  | { kind: "expired" }
  /** The server could not be reached, or failed; another try may find it back. */
  | { kind: "unreachable" };

const defaultHttpFetch: FetchFn = (input, init) => fetch(input, init);
let httpFetchImpl: FetchFn = defaultHttpFetch;

export function setHttpTransportFetchForTests(impl: FetchFn | null): void {
  httpFetchImpl = impl ?? defaultHttpFetch;
}

export class HttpTransport implements McpClient {
  private url: string;
  private serverName: string;
  private config: HttpServerConfig;
  private headers: Record<string, string>;
  private sessionId: string | null = null;
  /** The last event id the listening stream carried, so a reopened one can resume after it. */
  private lastEventId: string | null = null;
  private nextId = 1;
  private readonly toolList = new ServerToolList();
  private readonly notices: NoticeIntake;
  private readonly failures = new TransientFailureStreak();
  private instructions: string | null = null;
  private capabilities: McpServerCapabilities | null = null;
  private closed = false;
  private readonly lifetime = new AbortController();
  private readonly timeoutMs: number;
  private readonly toolLimits: ToolCallLimits;
  private readonly hooks: McpConnectionHooks;

  private constructor(options: {
    serverName: string;
    config: HttpServerConfig;
    headers: Record<string, string>;
    hooks: McpConnectionHooks;
  }) {
    this.serverName = options.serverName;
    this.config = options.config;
    this.url = options.config.url;
    this.headers = options.headers;
    this.timeoutMs = effectiveMcpTimeoutMs(options.config.timeout);
    this.toolLimits = toolCallLimits(options.config);
    this.hooks = options.hooks;
    this.notices = new NoticeIntake(options.serverName, this.toolList, () => this.capabilities);
  }

  static async create(
    serverName: string,
    config: HttpServerConfig,
    hooks: McpConnectionHooks = UNOBSERVED_CONNECTION,
  ): Promise<HttpTransport> {
    const headers = await buildHeaders({ serverName, config });
    const client = new HttpTransport({ serverName, config, headers, hooks });
    try {
      await client.initialize();
    } catch (error) {
      client.close();
      throw error;
    }
    void client.listen();
    return client;
  }

  private async initialize(): Promise<void> {
    const init = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: clientCapabilities(),
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    });
    this.instructions = parseInstructions(init);
    this.capabilities = parseServerCapabilities(init);
    await this.notify("notifications/initialized", {});
  }

  async listTools(): Promise<McpToolInfo[]> {
    if (this.closed)
      throw new Error(`MCP http \`${this.serverName}\` closed before \`tools/list\``);
    return this.toolList.read(() => listToolsVia((method, params) => this.request(method, params)));
  }

  async callTool(name: string, args: unknown, options: McpCallToolOptions = {}): Promise<unknown> {
    const { signal, onProgress } = options;
    return callToolVia(
      (method, params, deadline) => this.request(method, params, { signal, deadline }),
      { name, args, limits: this.toolLimits, notices: this.notices, onProgress },
    );
  }

  async listPrompts(): Promise<McpPromptInfo[]> {
    return listPromptsVia((method, params) => this.request(method, params));
  }

  async getPrompt(name: string, args: Record<string, string>): Promise<unknown> {
    return getPromptVia((method, params) => this.request(method, params), { name, args });
  }

  async listResources(): Promise<McpResourceInfo[]> {
    return listResourcesVia((method, params) => this.request(method, params));
  }

  async readResource(uri: string): Promise<unknown> {
    return readResourceVia((method, params) => this.request(method, params), uri);
  }

  async listDirectory(uri: string, options?: { cursor?: string }): Promise<McpDirectoryListPage> {
    return listDirectoryPageVia(
      (method, params) => this.request(method, params),
      uri,
      options?.cursor,
    );
  }

  serverCapabilities(): McpServerCapabilities | null {
    return this.capabilities;
  }

  serverInstructions(): string | null {
    return this.instructions;
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.toolList.forget();
    this.lifetime.abort(new Error(`MCP http \`${this.serverName}\` client closed`));
    this.hooks.onClosed();
  }

  private async request(
    method: string,
    params: unknown,
    { signal, deadline }: RequestOptions = {},
  ): Promise<unknown> {
    if (this.closed) throw new Error(`MCP http \`${this.serverName}\` closed before \`${method}\``);
    if (signal?.aborted) throw new AbortError();
    const owned = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    if (deadline === undefined) {
      return this.roundTrip(method, params, {
        signal: () => mcpRequestSignal(owned, this.timeoutMs),
        alive: () => {},
      });
    }
    return this.boundedRoundTrip(method, params, { owned, deadline });
  }

  /** A request held to its own deadline: each sign of life on its reply restarts the idle wait. */
  private async boundedRoundTrip(
    method: string,
    params: unknown,
    bounds: { owned: AbortSignal; deadline: RequestDeadline },
  ): Promise<unknown> {
    const { owned, deadline } = bounds;
    const expiry = new AbortController();
    deadline.start((error) => expiry.abort(error));
    const bounded = AbortSignal.any([owned, expiry.signal]);
    try {
      return await this.roundTrip(method, params, {
        signal: () => bounded,
        alive: () => deadline.touch(),
      });
    } finally {
      deadline.clear();
    }
  }

  private async roundTrip(method: string, params: unknown, exchange: Exchange): Promise<unknown> {
    const message = await this.send(method, params, true, exchange);
    if (message.error) {
      throw new McpRpcError(method, message.error);
    }
    return message.result ?? null;
  }

  private async send(
    method: string,
    params: unknown,
    allowRetry: boolean,
    exchange: Exchange,
  ): Promise<JsonRpcResponse> {
    if (this.closed) throw new Error(`MCP http \`${this.serverName}\` closed before \`${method}\``);
    const id = this.nextId++;
    const sentSession = this.sessionId;
    const signal = exchange.signal();
    const stopCancelling = this.cancelOnAbort(signal, { id, method });
    const sentAuthorization = this.headers.Authorization;
    try {
      let res: Response;
      try {
        res = await this.post({
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          signal,
        });
      } catch (error) {
        this.recordFailure(error);
        throw error;
      }
      const newSession = res.headers.get("Mcp-Session-Id");
      if (newSession) this.sessionId = newSession;
      if (res.status === UNAUTHORIZED) {
        // The refused id never ran; a stop during the retry concerns the retry's own id.
        stopCancelling();
        return await this.onUnauthorized({
          method,
          params,
          allowRetry,
          res,
          exchange,
          sentAuthorization,
        });
      }
      if (!res.ok) {
        // A refusal on authorization grounds reports its status alone: its body is the
        // server's text, and may echo the credentials it refused.
        const text = res.status === FORBIDDEN ? "" : await safeReadText(res);
        const error = new McpHttpError(
          `MCP http \`${this.serverName}\` ${method} → HTTP ${res.status}${text ? `: ${clip(text)}` : ""}`,
          res.status,
        );
        // A server that no longer knows the session it gave us has ended it; a new
        // connection starts a new one.
        if (res.status === NOT_FOUND && sentSession !== null) this.close();
        else this.recordFailure(error);
        throw error;
      }
      try {
        const response = await this.readReply(res, id, exchange);
        this.failures.succeeded();
        return response;
      } catch (error) {
        this.recordFailure(error);
        throw error;
      }
    } finally {
      stopCancelling();
    }
  }

  /**
   * Until the returned stop runs, `signal` firing also asks the server to drop
   * request `id`: ending the HTTP exchange alone does not cancel it.
   */
  private cancelOnAbort(signal: AbortSignal, request: { id: number; method: string }): () => void {
    const abandon = (): void =>
      announceCancelled(this, { ...request, reason: errorMessage(signal.reason) });
    signal.addEventListener("abort", abandon, { once: true });
    return () => signal.removeEventListener("abort", abandon);
  }

  /** A connection whose requests keep failing in passing is gone: closing it lets it be dialed again. */
  private recordFailure(error: unknown): void {
    if (this.failures.failed(error)) this.close();
  }

  /**
   * The reply to request `expectId`. A server may answer with an event stream
   * and send its own requests and notices ahead of the reply; each is handled
   * as it arrives rather than skipped.
   */
  private async readReply(
    res: Response,
    expectId: number,
    exchange: Exchange,
  ): Promise<JsonRpcResponse> {
    if (!isEventStream(res)) return (await res.json()) as JsonRpcResponse;
    if (!res.body) throw new Error("MCP http: empty SSE response");
    for await (const event of parseSse(observedBody(res.body, exchange.alive))) {
      const message = eventMessage(event);
      if (message === null) continue;
      if (isReplyTo(message, expectId)) return message;
      this.receive(message);
    }
    throw new Error(`MCP http: SSE stream ended without response for id ${expectId}`);
  }

  /** A message from the server that is not the reply being read for. */
  private receive(message: Record<string, unknown>): void {
    if (isInboundRequest(message)) {
      void replyToInbound({
        message,
        server: this.serverName,
        signal: this.lifetime.signal,
        send: (reply) => {
          void this.postMessage(reply);
        },
      });
      return;
    }
    if (isInboundNotice(message)) this.notices.take(message);
  }

  /**
   * Holds the stream a server sends its own messages on, for as long as it
   * offers one. A stream that drops is reopened after a wait, and every list
   * the server announces is read again then, since a change may have gone by
   * unheard. A server that cannot be reached again is gone, and so is this
   * connection.
   */
  private async listen(): Promise<void> {
    const first = await this.openListeningStream();
    if (first.kind !== "open") return;
    let body = first.body;
    let failures = 0;
    while (true) {
      const openedAt = Date.now();
      await this.readListeningStream(body);
      if (Date.now() - openedAt >= LISTEN_HELD_MS) failures = 0;
      let next: ListeningStream = { kind: "unreachable" };
      while (next.kind === "unreachable") {
        if (this.closed) return;
        if (failures === LISTEN_REOPEN_ATTEMPTS) {
          this.close();
          return;
        }
        failures += 1;
        await reconnectClock().wait(listenReopenDelayMs(failures), this.lifetime.signal);
        if (this.closed) return;
        next = await this.openListeningStream();
      }
      if (next.kind === "declined") return;
      if (next.kind === "expired") {
        this.close();
        return;
      }
      body = next.body;
      this.notices.takeMissedChanges();
    }
  }

  /** Asks for the server's own stream. A server that offers none answers with anything but one. */
  private async openListeningStream(): Promise<ListeningStream> {
    const sentSession = this.sessionId;
    let res: Response;
    try {
      res = await fetchFollowingRedirects({
        fetchImpl: httpFetchImpl,
        url: this.url,
        init: { method: "GET", headers: this.listeningHeaders(), signal: this.lifetime.signal },
        rule: credentialRedirectRule,
      });
    } catch {
      return { kind: "unreachable" };
    }
    if (res.ok && isEventStream(res) && res.body) return { kind: "open", body: res.body };
    await discardBody(res);
    if (res.status === NOT_FOUND && sentSession !== null) return { kind: "expired" };
    if (res.status >= FIRST_SERVER_FAILURE) return { kind: "unreachable" };
    return { kind: "declined" };
  }

  private async readListeningStream(body: ReadableStream<Uint8Array>): Promise<void> {
    try {
      for await (const event of parseSse(body)) {
        if (this.closed) return;
        if (event.id !== undefined) this.lastEventId = event.id;
        const message = eventMessage(event);
        if (message !== null) this.receive(message);
      }
    } catch {
      // The stream dropped; whoever holds it decides whether to open it again.
    }
  }

  /**
   * A refused request is judged by the credential it was sent with: requests refused
   * together share one renewal, and each goes out once more with the renewed token.
   */
  private async onUnauthorized(refused: {
    method: string;
    params: unknown;
    allowRetry: boolean;
    res: Response;
    exchange: Exchange;
    sentAuthorization: string | undefined;
  }): Promise<JsonRpcResponse> {
    const { method, params, exchange, sentAuthorization } = refused;
    const challenge = refused.res.headers.get("WWW-Authenticate");
    if (
      refused.allowRetry &&
      !hasManualAuthHeader(this.config) &&
      tokenBoundToServer(this.serverName, this.url)
    ) {
      if (this.headers.Authorization !== sentAuthorization) {
        return this.send(method, params, false, exchange);
      }
      const rejected = rejectsBearerToken(challenge) ? sentAuthorization : undefined;
      const refreshed = await refreshWithLock(this.serverName, this.url, rejected);
      if (refreshed.kind === "header" && refreshed.value !== sentAuthorization) {
        this.headers = { ...this.headers, Authorization: refreshed.value };
        return this.send(method, params, false, exchange);
      }
    }
    throw unauthorizedError(`MCP http \`${this.serverName}\` ${method}`, challenge);
  }

  private post(init: { body: string; signal: AbortSignal }): Promise<Response> {
    return fetchFollowingRedirects({
      fetchImpl: httpFetchImpl,
      url: this.url,
      init: { ...init, method: "POST", headers: this.requestHeaders() },
      rule: credentialRedirectRule,
    });
  }

  private requestHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...this.headers,
      ...this.sessionHeaders(),
    };
  }

  private listeningHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "text/event-stream",
      ...this.headers,
      ...this.sessionHeaders(),
    };
    if (this.lastEventId !== null) headers["Last-Event-ID"] = this.lastEventId;
    return headers;
  }

  private sessionHeaders(): Record<string, string> {
    return this.sessionId === null ? {} : { "Mcp-Session-Id": this.sessionId };
  }

  announce(method: string, params: unknown): void {
    void this.notify(method, params);
  }

  private notify(method: string, params: unknown): Promise<void> {
    return this.postMessage({ jsonrpc: "2.0", method, params });
  }

  /** Sends what expects no reply: a notice, or our answer to a question the server asked. */
  private async postMessage(message: object): Promise<void> {
    if (this.closed) return;
    try {
      const res = await this.post({
        body: JSON.stringify(message),
        signal: mcpRequestSignal(this.lifetime.signal, this.timeoutMs),
      });
      await discardBody(res);
    } catch {
      // Nothing waits on it: a server that went away simply does not hear it.
    }
  }
}

/**
 * A Bearer challenge saying the token itself is invalid, or giving no reason, means the
 * token sent was refused: worth one forced refresh. Any other error, such as
 * `insufficient_scope`, is not something a new token for the same grant fixes.
 */
function rejectsBearerToken(header: string | null): boolean {
  const challenge = parseWwwAuthenticate(header);
  if (challenge?.scheme.toLowerCase() !== "bearer") return false;
  return challenge.error === null || challenge.error === "invalid_token";
}

/** The same bytes, with `onBytes` told each time some arrive. */
function observedBody(
  body: ReadableStream<Uint8Array>,
  onBytes: () => void,
): ReadableStream<Uint8Array> {
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, output) {
        onBytes();
        output.enqueue(chunk);
      },
    }),
  );
}

function isEventStream(res: Response): boolean {
  return (res.headers.get("Content-Type") ?? "").toLowerCase().includes("text/event-stream");
}

/** The JSON-RPC message an event carries, or null for a keep-alive, another kind of event, or noise. */
function eventMessage(event: SseEvent): Record<string, unknown> | null {
  if (event.event !== undefined && event.event !== "message") return null;
  if (event.data.length === 0) return null;
  try {
    const message: unknown = JSON.parse(event.data);
    return isRecord(message) ? message : null;
  } catch {
    return null;
  }
}

function isReplyTo(message: unknown, id: number): message is JsonRpcResponse {
  return isRecord(message) && message.id === id && typeof message.method !== "string";
}

async function discardBody(res: Response): Promise<void> {
  try {
    await res.body?.cancel();
  } catch {
    // A body that cannot be cancelled is already gone.
  }
}

async function safeReadText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function clip(text: string): string {
  return clipWellFormed(text, 200);
}
