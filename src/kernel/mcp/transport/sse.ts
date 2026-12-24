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
import {
  fixedBudget,
  RequestDeadline,
  type RequestOptions,
} from "@/kernel/mcp/protocol/request-deadline.ts";
import {
  announceCancelled,
  mcpRequestSignal,
  rejectPendingOnAbort,
} from "@/kernel/mcp/protocol/request-signal.ts";
import { type ToolCallLimits, toolCallLimits } from "@/kernel/mcp/protocol/tool-call-budget.ts";
import {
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
  McpTimeoutError,
  type McpToolInfo,
  type SseServerConfig,
  UNOBSERVED_CONNECTION,
} from "@/kernel/mcp/protocol/types.ts";
import { clientCapabilities } from "@/kernel/mcp/transport/capabilities.ts";
import { type FetchFn, fetchFollowingRedirects } from "@/kernel/std/fetch-redirects.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { parseBlock } from "@/kernel/std/stream/sse.ts";
import {
  buildHeaders,
  credentialRedirectRule,
  headersForDestination,
  sameOrigin,
} from "./headers.ts";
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
const ACCEPTED = 202;

const defaultSseFetch: FetchFn = (input, init) => fetch(input, init);
let sseFetchImpl: FetchFn = defaultSseFetch;

export function setSseTransportFetchForTests(impl: FetchFn | null): void {
  sseFetchImpl = impl ?? defaultSseFetch;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  deadline: RequestDeadline;
  method: string;
  dropAbort: () => void;
}

export class SseTransport implements McpClient {
  private serverName: string;
  private streamUrl: string;
  private headers: Record<string, string>;
  private postUrl: string | null = null;
  private postUrlReady: Promise<void>;
  private resolvePostUrl: () => void = () => {};
  private rejectPostUrl: (err: Error) => void = () => {};
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private readonly toolList = new ServerToolList();
  private instructions: string | null = null;
  private capabilities: McpServerCapabilities | null = null;
  private readonly notices: NoticeIntake;
  private readonly failures = new TransientFailureStreak();
  private closed = false;
  private streamAbort = new AbortController();
  private readonly timeoutMs: number;
  private readonly toolLimits: ToolCallLimits;
  private readonly hooks: McpConnectionHooks;

  private constructor(options: {
    serverName: string;
    config: SseServerConfig;
    headers: Record<string, string>;
    hooks: McpConnectionHooks;
  }) {
    this.serverName = options.serverName;
    this.notices = new NoticeIntake(options.serverName, this.toolList, () => this.capabilities);
    this.streamUrl = options.config.url;
    this.headers = options.headers;
    this.timeoutMs = effectiveMcpTimeoutMs(options.config.timeout);
    this.toolLimits = toolCallLimits(options.config);
    this.hooks = options.hooks;
    this.postUrlReady = new Promise<void>((resolve, reject) => {
      this.resolvePostUrl = resolve;
      this.rejectPostUrl = reject;
    });
  }

  static async create(
    serverName: string,
    config: SseServerConfig,
    hooks: McpConnectionHooks = UNOBSERVED_CONNECTION,
  ): Promise<SseTransport> {
    const headers = await buildHeaders({ serverName, config });
    const client = new SseTransport({ serverName, config, headers, hooks });
    try {
      void client.openStream();
      await client.waitForPostUrl();
      await client.initialize();
      return client;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  private async openStream(): Promise<void> {
    try {
      const res = await this.send(this.streamUrl, {
        method: "GET",
        headers: { Accept: "text/event-stream" },
        signal: this.streamAbort.signal,
      });
      if (res.status === UNAUTHORIZED) {
        const err = unauthorizedError(
          `MCP sse \`${this.serverName}\` stream`,
          res.headers.get("WWW-Authenticate"),
        );
        this.rejectPostUrl(err);
        this.closeWithError(err);
        return;
      }
      if (!res.ok || !res.body) {
        const err = new McpHttpError(
          `MCP sse \`${this.serverName}\` stream HTTP ${res.status}${res.body ? "" : " (no body)"}`,
          res.status,
        );
        this.rejectPostUrl(err);
        this.closeWithError(err);
        return;
      }
      await this.consumeStream(res.body);
      this.closeWithError(new Error(`MCP sse \`${this.serverName}\` stream ended`));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      this.rejectPostUrl(err);
      this.closeWithError(err);
    }
  }

  private async consumeStream(body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    try {
      const decoder = new TextDecoder();
      let buffer = "";
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let idx = buffer.indexOf("\n\n");
        while (idx >= 0) {
          this.handleFrame(buffer.slice(0, idx));
          buffer = buffer.slice(idx + 2);
          idx = buffer.indexOf("\n\n");
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {}
      reader.releaseLock();
    }
  }

  private handleFrame(block: string): void {
    const frame = parseBlock(block);
    const event = frame.event ?? "message";
    const data = frame.data;
    if (event === "endpoint") {
      this.acceptEndpoint(data);
      return;
    }
    if (event !== "message") return;
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(data) as JsonRpcResponse;
    } catch {
      return;
    }
    // A message carrying a method is the server asking us something, not
    // answering: it gets a reply of its own rather than being dropped.
    if (isInboundRequest(msg)) {
      void replyToInbound({
        message: msg,
        server: this.serverName,
        signal: this.streamAbort.signal,
        send: (reply) => {
          void this.postReply(reply);
        },
      });
      return;
    }
    // A method with no id is the server telling us something. Nothing may be
    // watching it, but dropping it before anyone can is how a catalog goes stale.
    if (isInboundNotice(msg)) {
      this.notices.take(msg);
      return;
    }
    if (typeof msg.id !== "number") return;
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    this.pending.delete(msg.id);
    pending.deadline.clear();
    pending.dropAbort();
    if (msg.error) {
      pending.reject(new McpRpcError(pending.method, msg.error));
      return;
    }
    pending.resolve(msg.result ?? null);
  }

  /**
   * The server names where requests go, but only on the stream's own origin: an
   * endpoint anywhere else would receive the credentials, so the connection fails.
   */
  private acceptEndpoint(reference: string): void {
    const endpoint = resolveEndpoint(this.streamUrl, reference);
    if (endpoint === null) {
      const err = new Error(
        `MCP sse \`${this.serverName}\` refused an endpoint outside the stream's origin ${new URL(this.streamUrl).origin} and sent no request there`,
      );
      this.rejectPostUrl(err);
      this.closeWithError(err);
      return;
    }
    this.postUrl = endpoint;
    this.resolvePostUrl();
  }

  /** One request to the server, carrying only the headers its destination may see. */
  private send(
    url: string,
    init: RequestInit & { headers: Record<string, string> },
  ): Promise<Response> {
    return fetchFollowingRedirects({
      fetchImpl: sseFetchImpl,
      url,
      init: {
        ...init,
        headers: { ...init.headers, ...headersForDestination(this.headers, this.streamUrl, url) },
      },
      rule: credentialRedirectRule,
    });
  }

  private async waitForPostUrl(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new McpTimeoutError(`MCP sse \`${this.serverName}\` endpoint frame timeout`)),
        this.timeoutMs,
      );
    });
    try {
      await Promise.race([this.postUrlReady, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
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
    if (this.closed) throw new Error(`MCP sse \`${this.serverName}\` closed before \`tools/list\``);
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
    this.closeWithError(new Error("MCP sse client closed"));
  }

  private closeWithError(err: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.toolList.forget();
    this.rejectPostUrl(err);
    try {
      this.streamAbort.abort(err);
    } catch {}
    for (const [, pending] of this.pending) {
      pending.deadline.clear();
      pending.dropAbort();
      pending.reject(err);
    }
    this.pending.clear();
    this.hooks.onClosed();
  }

  private async request(
    method: string,
    params: unknown,
    { signal, deadline }: RequestOptions = {},
  ): Promise<unknown> {
    if (this.closed) throw new Error(`MCP sse \`${this.serverName}\` closed before \`${method}\``);
    if (!this.postUrl) throw new Error(`MCP sse \`${this.serverName}\` post URL not set`);
    if (signal?.aborted) throw new AbortError();
    const id = this.nextId++;
    const postAbort = new AbortController();
    const owned = AbortSignal.any([postAbort.signal, this.streamAbort.signal]);
    // A request held to its own budget is bounded by it alone, POST included;
    // any other POST keeps the request timeout of its own.
    const postSignal = deadline ? owned : mcpRequestSignal(owned, this.timeoutMs);
    const pendingDeadline = deadline ?? this.requestDeadline(method);
    return new Promise<unknown>((resolve, reject) => {
      const settle = (fn: () => void): void => {
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        pending.deadline.clear();
        pending.dropAbort();
        fn();
      };
      const abandon = (error: Error): void =>
        settle(() => {
          reject(error);
          announceCancelled(this, { id, method, reason: error.message });
        });
      pendingDeadline.start(abandon);
      const dropTurnAbort = rejectPendingOnAbort(signal, abandon);
      const dropAbort = (): void => {
        dropTurnAbort();
        postAbort.abort();
      };
      this.pending.set(id, { resolve, reject, deadline: pendingDeadline, method, dropAbort });
      // Arm correlation and the deadline before sending: the stream may answer
      // before the POST acknowledgement, and both phases share one deadline.
      void this.postRequest({ id, method, params }, postSignal).catch((error: unknown) => {
        settle(() => reject(error instanceof Error ? error : new Error(String(error))));
      });
    });
  }

  private requestDeadline(method: string): RequestDeadline {
    return new RequestDeadline(
      fixedBudget(
        this.timeoutMs,
        () =>
          new McpTimeoutError(`MCP sse \`${method}\` timed out after ${this.timeoutMs / 1000}s`),
      ),
    );
  }

  private async postRequest(
    request: { id: number; method: string; params: unknown },
    signal: AbortSignal,
  ): Promise<void> {
    if (this.closed || !this.postUrl) throw new Error("MCP sse client closed");
    const { id, method, params } = request;
    try {
      const res = await this.send(this.postUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal,
      });
      if (!res.ok && res.status !== ACCEPTED) {
        throw new McpHttpError(
          `MCP sse \`${this.serverName}\` ${method} POST → HTTP ${res.status}`,
          res.status,
        );
      }
      await res.body?.cancel();
      this.failures.succeeded();
    } catch (error) {
      if (this.failures.failed(error)) {
        this.closeWithError(
          new Error(`MCP sse \`${this.serverName}\` lost: its requests keep failing`),
        );
      }
      throw error;
    }
  }

  /** Sends an answer back up the same POST endpoint the requests go out on. */
  private async postReply(reply: object): Promise<void> {
    if (this.closed || !this.postUrl) return;
    try {
      await this.send(this.postUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(reply),
        signal: mcpRequestSignal(this.streamAbort.signal, this.timeoutMs),
      });
    } catch {
      // The connection went away mid-answer; the server has already stopped
      // waiting, and the stream's own teardown is what reports it.
    }
  }

  announce(method: string, params: unknown): void {
    void this.notify(method, params).catch(() => {});
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.closed || !this.postUrl) return;
    try {
      await this.send(this.postUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", method, params }),
        signal: mcpRequestSignal(this.streamAbort.signal, this.timeoutMs),
      });
    } catch {}
  }
}

function resolveEndpoint(streamUrl: string, reference: string): string | null {
  try {
    const endpoint = new URL(reference.trim(), streamUrl);
    return sameOrigin(endpoint, streamUrl) ? endpoint.toString() : null;
  } catch {
    return null;
  }
}
