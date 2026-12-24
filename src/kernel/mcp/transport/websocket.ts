import WebSocket, { type RawData } from "ws";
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
import { announceCancelled, rejectPendingOnAbort } from "@/kernel/mcp/protocol/request-signal.ts";
import { type ToolCallLimits, toolCallLimits } from "@/kernel/mcp/protocol/tool-call-budget.ts";
import {
  type McpCallToolOptions,
  type McpClient,
  McpConnectionClosedError,
  type McpConnectionHooks,
  type McpDirectoryListPage,
  type McpPromptInfo,
  type McpResourceInfo,
  McpRpcError,
  type McpServerCapabilities,
  type McpToolInfo,
  UNOBSERVED_CONNECTION,
  type WebSocketServerConfig,
} from "@/kernel/mcp/protocol/types.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { clientCapabilities } from "./capabilities.ts";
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

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  method: string;
  deadline: RequestDeadline;
  dropAbort: () => void;
}

export class WebSocketTransport implements McpClient {
  private readonly socket: WebSocket;
  private readonly timeoutMs: number;
  private readonly toolLimits: ToolCallLimits;
  private readonly lifetime = new AbortController();
  private readonly decoder = new TextDecoder();
  private readonly pending = new Map<number, PendingRequest>();
  private finishConnect: ((error?: Error) => void) | null = null;
  private nextId = 1;
  private closed = false;
  private readonly toolList = new ServerToolList();
  private instructions: string | null = null;
  private capabilities: McpServerCapabilities | null = null;
  private readonly notices: NoticeIntake;

  private constructor(
    private readonly serverName: string,
    config: WebSocketServerConfig,
    private readonly hooks: McpConnectionHooks,
  ) {
    this.notices = new NoticeIntake(serverName, this.toolList, () => this.capabilities);
    const url = new URL(config.url);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") {
      throw new Error("MCP websocket: URL must use ws:// or wss://");
    }
    this.timeoutMs = effectiveMcpTimeoutMs(config.timeout);
    this.toolLimits = toolCallLimits(config);
    this.socket = new WebSocket(url, "mcp", { headers: config.headers });
    this.socket.on("message", this.onMessage);
    this.socket.on("error", this.onError);
    this.socket.on("close", this.onClose);
  }

  static async create(
    name: string,
    config: WebSocketServerConfig,
    hooks: McpConnectionHooks = UNOBSERVED_CONNECTION,
  ): Promise<WebSocketTransport> {
    const client = new WebSocketTransport(name, config, hooks);
    try {
      await client.connect();
      await client.initialize();
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  private connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      const onOpen = (): void => this.finishConnect?.();
      const timer = setTimeout(() => {
        this.shutdown(
          new Error(
            `MCP websocket \`${this.serverName}\` connect timed out after ${this.timeoutMs}ms`,
          ),
        );
      }, this.timeoutMs);
      this.finishConnect = (error) => {
        this.finishConnect = null;
        clearTimeout(timer);
        this.socket.off("open", onOpen);
        if (error) reject(error);
        else resolve();
      };
      this.socket.once("open", onOpen);
    });
  }

  private async initialize(): Promise<void> {
    const initialized = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: clientCapabilities(),
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    });
    const capabilities = parseServerCapabilities(initialized);
    if (
      !isRecord(initialized) ||
      typeof initialized.protocolVersion !== "string" ||
      !isRecord(initialized.serverInfo) ||
      typeof initialized.serverInfo.name !== "string" ||
      typeof initialized.serverInfo.version !== "string" ||
      capabilities === null
    ) {
      throw new Error(`MCP websocket \`${this.serverName}\` invalid initialize response`);
    }
    this.instructions = parseInstructions(initialized);
    this.capabilities = capabilities;
    await this.write({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
  }

  private readonly onMessage = (data: RawData): void => {
    if (this.closed) return;
    let message: unknown;
    try {
      const bytes = Array.isArray(data) ? Buffer.concat(data) : data;
      message = JSON.parse(this.decoder.decode(bytes));
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (message.jsonrpc === "2.0" && isInboundRequest(message)) {
      void replyToInbound({
        message,
        server: this.serverName,
        signal: this.lifetime.signal,
        send: (reply) => {
          if (!this.closed) void this.write(reply).catch(this.onError);
        },
      }).catch(this.onError);
      return;
    }
    if (message.jsonrpc === "2.0" && isInboundNotice(message)) {
      this.notices.take(message);
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.takePending(message.id);
    if (!pending) return;
    if (message.jsonrpc === "2.0" && "result" in message && !("error" in message)) {
      pending.resolve(message.result);
      return;
    }
    if (
      message.jsonrpc === "2.0" &&
      !("result" in message) &&
      isRecord(message.error) &&
      typeof message.error.code === "number" &&
      typeof message.error.message === "string"
    ) {
      pending.reject(new McpRpcError(pending.method, message.error));
      return;
    }
    pending.reject(new Error(`MCP websocket invalid response for \`${pending.method}\``));
  };

  private readonly onError = (error: unknown): void => {
    if (error instanceof Error) {
      this.shutdown(error);
      return;
    }
    // Bun's ws adapter emits ErrorEvent rather than the underlying Error.
    const detail =
      isRecord(error) && typeof error.message === "string" ? error.message : String(error);
    this.shutdown(new Error(`MCP websocket \`${this.serverName}\`: ${detail}`));
  };

  private readonly onClose = (): void => {
    this.shutdown(
      new McpConnectionClosedError(`MCP websocket \`${this.serverName}\` connection closed`),
    );
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
  };

  private write(message: object): Promise<void> {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`MCP websocket \`${this.serverName}\` client closed`));
    }
    return new Promise((resolve, reject) => {
      this.socket.send(JSON.stringify(message), (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  private request(
    method: string,
    params: unknown,
    { signal, deadline = this.requestDeadline(method) }: RequestOptions = {},
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new Error(`MCP websocket closed before \`${method}\``));
    }
    if (signal?.aborted) return Promise.reject(new AbortError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      deadline.start((error) => this.cancelRequest(id, error));
      const dropAbort = rejectPendingOnAbort(signal, (error) => this.cancelRequest(id, error));
      this.pending.set(id, { resolve, reject, deadline, method, dropAbort });
      void this.write({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) => {
        this.takePending(id)?.reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  private requestDeadline(method: string): RequestDeadline {
    return new RequestDeadline(
      fixedBudget(
        this.timeoutMs,
        () => new Error(`MCP request \`${method}\` timed out after ${this.timeoutMs}ms`),
      ),
    );
  }

  private cancelRequest(id: number, error: Error): void {
    const pending = this.takePending(id);
    if (!pending) return;
    pending.reject(error);
    announceCancelled(this, { id, method: pending.method, reason: error.message });
  }

  private takePending(id: number): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    pending.deadline.clear();
    pending.dropAbort();
    return pending;
  }

  announce(method: string, params: unknown): void {
    if (!this.closed) void this.write({ jsonrpc: "2.0", method, params }).catch(this.onError);
  }

  async listTools(): Promise<McpToolInfo[]> {
    if (this.closed) throw new Error("MCP websocket closed before `tools/list`");
    return this.toolList.read(() => listToolsVia((method, params) => this.request(method, params)));
  }

  async callTool(name: string, args: unknown, options: McpCallToolOptions = {}): Promise<unknown> {
    const { signal, onProgress } = options;
    return callToolVia(
      (method, params, deadline) => this.request(method, params, { signal, deadline }),
      { name, args, limits: this.toolLimits, notices: this.notices, onProgress },
    );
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

  async listPrompts(): Promise<McpPromptInfo[]> {
    return listPromptsVia((method, params) => this.request(method, params));
  }

  async getPrompt(name: string, args: Record<string, string>): Promise<unknown> {
    return getPromptVia((method, params) => this.request(method, params), { name, args });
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
    this.shutdown();
  }

  private shutdown(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.toolList.forget();
    this.lifetime.abort();
    this.finishConnect?.(error ?? new Error(`MCP websocket \`${this.serverName}\` client closed`));
    for (const [id, pending] of this.pending) {
      this.takePending(id)?.reject(
        error ??
          new McpConnectionClosedError(`MCP server closed while waiting for \`${pending.method}\``),
      );
    }
    this.socket.off("message", this.onMessage);
    // Connecting sockets can emit an error asynchronously from terminate(). Keep
    // that listener until close so cleanup never turns it into an uncaught error.
    if (this.socket.readyState !== WebSocket.CLOSED) this.socket.terminate();
    this.hooks.onClosed();
  }
}
