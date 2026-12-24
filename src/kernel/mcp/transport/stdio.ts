import { recordPayloadDiagnostic } from "@/devtools/payload.ts";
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
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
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
  type StdioServerConfig,
  UNOBSERVED_CONNECTION,
} from "@/kernel/mcp/protocol/types.ts";
import { clientCapabilities } from "@/kernel/mcp/transport/capabilities.ts";
import { stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import { bashCommand } from "@/kernel/std/proc/shell.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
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
  reject: (err: Error) => void;
  deadline: RequestDeadline;
  method: string;
  dropAbort: () => void;
}

interface WritableSink {
  write(bytes: Uint8Array): unknown;
  flush?: () => unknown;
  end?: () => unknown;
  close?: () => unknown;
}

export class StdioTransport implements McpClient {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private buffer = "";
  private closed = false;
  private timeoutMs = effectiveMcpTimeoutMs();
  private toolLimits: ToolCallLimits = toolCallLimits({ type: "stdio" });
  private readonly toolList = new ServerToolList();
  private instructions: string | null = null;
  private capabilities: McpServerCapabilities | null = null;
  private readonly notices: NoticeIntake;
  private writer: WritableStreamDefaultWriter<Uint8Array> | WritableSink | null = null;
  /** Aborted on close, so an answer in flight learns the connection is gone. */
  private readonly lifetime = new AbortController();

  /** `serverName` names this server to whoever answers its questions. */
  private constructor(
    private readonly serverName: string,
    private readonly hooks: McpConnectionHooks,
  ) {
    this.notices = new NoticeIntake(serverName, this.toolList, () => this.capabilities);
  }

  static async spawn(
    config: StdioServerConfig,
    name = "mcp",
    hooks: McpConnectionHooks = UNOBSERVED_CONNECTION,
  ): Promise<StdioTransport> {
    const client = new StdioTransport(name, hooks);
    try {
      await client.start(config);
      return client;
    } catch (error) {
      client.close();
      throw error;
    }
  }

  private async start(config: StdioServerConfig): Promise<void> {
    this.timeoutMs = effectiveMcpTimeoutMs(config.timeout);
    this.toolLimits = toolCallLimits(config);
    const command = buildShellCommand(config);
    const proc = spawnOwnedProcess(
      bashCommand(command),
      {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
        env: buildEnv(config),
        ...(config.cwd ? { cwd: config.cwd } : {}),
      },
      { command, kind: "service" },
    );
    this.proc = proc;
    this.writer = openWriter(proc.stdin);
    this.readLoop().catch(() => this.close());
    proc.exited.then(() => this.close()).catch(() => this.close());

    const initialized = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: clientCapabilities(),
      clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
    });
    this.instructions = parseInstructions(initialized);
    this.capabilities = parseServerCapabilities(initialized);
    this.notify("notifications/initialized", {});
  }

  private async readLoop(): Promise<void> {
    if (!this.proc) return;
    const reader = this.proc.stdout as ReadableStream<Uint8Array>;
    const decoder = new TextDecoder();
    for await (const chunk of reader) {
      this.buffer += decoder.decode(chunk, { stream: true });
      let idx = this.buffer.indexOf("\n");
      while (idx >= 0) {
        recordPayloadDiagnostic(
          "mcp-stdio-buffer",
          undefined,
          { toolName: "json-rpc", toolUseId: "pending-response" },
          { payloadChars: this.buffer.length },
        );
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        recordPayloadDiagnostic(
          "mcp-stdio-line",
          undefined,
          { toolName: "json-rpc", toolUseId: "pending-response" },
          { payloadChars: line.length },
        );
        if (line.length > 0) this.handleLine(line);
        idx = this.buffer.indexOf("\n");
      }
    }
  }

  private handleLine(line: string): void {
    let msg: JsonRpcResponse;
    try {
      msg = JSON.parse(line) as JsonRpcResponse;
    } catch {
      return;
    }
    // A message carrying a method is the server asking us something, not
    // answering: it gets a reply of its own rather than being dropped.
    if (isInboundRequest(msg)) {
      void replyToInbound({
        message: msg,
        server: this.serverName,
        signal: this.lifetime.signal,
        send: (reply) => {
          if (!this.closed) this.write(reply as JsonRpcNotification);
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
    recordPayloadDiagnostic(
      "mcp-stdio-parsed",
      undefined,
      { toolName: pending.method, toolUseId: `rpc-${msg.id}` },
      { payloadChars: line.length },
    );
    this.pending.delete(msg.id);
    pending.deadline.clear();
    pending.dropAbort();
    if (msg.error) {
      pending.reject(new McpRpcError(pending.method, msg.error));
      return;
    }
    pending.resolve(msg.result ?? null);
  }

  private write(value: JsonRpcRequest | JsonRpcNotification): void {
    if (!this.writer || this.closed) throw new Error("MCP stdio: client closed");
    const bytes = new TextEncoder().encode(`${JSON.stringify(value)}\n`);
    const result = this.writer.write(bytes);
    if (isPromiseLike(result)) result.catch(() => this.close());
    if (isWritableSink(this.writer) && this.writer.flush) {
      const flushed = this.writer.flush();
      if (isPromiseLike(flushed)) flushed.catch(() => this.close());
    }
  }

  private request(
    method: string,
    params: unknown,
    { signal, deadline = this.requestDeadline(method) }: RequestOptions = {},
  ): Promise<unknown> {
    if (this.closed)
      return Promise.reject(new McpConnectionClosedError(`MCP server closed before \`${method}\``));
    if (signal?.aborted) return Promise.reject(new AbortError());
    const id = this.nextId++;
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
      deadline.start(abandon);
      const dropAbort = rejectPendingOnAbort(signal, abandon);
      this.pending.set(id, { resolve, reject, deadline, method, dropAbort });
      try {
        this.write({ jsonrpc: "2.0", id, method, params });
      } catch (e) {
        settle(() => reject(e instanceof Error ? e : new Error(String(e))));
      }
    });
  }

  private requestDeadline(method: string): RequestDeadline {
    return new RequestDeadline(
      fixedBudget(
        this.timeoutMs,
        () => new Error(`MCP request \`${method}\` timed out after ${this.timeoutMs / 1000}s`),
      ),
    );
  }

  announce(method: string, params: unknown): void {
    if (this.closed) return;
    try {
      this.notify(method, params);
    } catch {
      // The connection went away; the close path is what reports that.
    }
  }

  private notify(method: string, params: unknown): void {
    try {
      this.write({ jsonrpc: "2.0", method, params });
    } catch {}
  }

  async listTools(): Promise<McpToolInfo[]> {
    if (this.closed) throw new Error("MCP server closed before `tools/list`");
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
    this.lifetime.abort();
    for (const [, pending] of this.pending) {
      pending.deadline.clear();
      pending.dropAbort();
      pending.reject(
        new McpConnectionClosedError(`MCP server closed while waiting for \`${pending.method}\``),
      );
    }
    this.pending.clear();
    closeWriter(this.writer);
    this.writer = null;
    // The server's whole tree goes with the connection, not just the shell that started it.
    if (this.proc) void stopProcessGroup(this.proc.pid);
    this.proc = null;
    this.hooks.onClosed();
  }
}

function buildShellCommand(config: StdioServerConfig): string {
  return [config.command, ...config.args].map(shellQuote).join(" ");
}

function shellQuote(value: string): string {
  if (value.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function buildEnv(config: StdioServerConfig): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === "string") merged[key] = value;
  }
  if (config.env) {
    for (const [key, value] of Object.entries(config.env)) merged[key] = value;
  }
  return merged;
}

function openWriter(stdin: unknown): WritableStreamDefaultWriter<Uint8Array> | WritableSink {
  if (stdin instanceof WritableStream) return stdin.getWriter();
  if (isWritableSink(stdin)) return stdin;
  throw new Error("MCP stdio: stdin handle is not writable");
}

function closeWriter(writer: WritableStreamDefaultWriter<Uint8Array> | WritableSink | null): void {
  if (!writer) return;
  try {
    const closed = "close" in writer ? writer.close?.() : undefined;
    if (isPromiseLike(closed)) closed.catch(() => {});
  } catch {}
  try {
    const ended = "end" in writer ? (writer as WritableSink).end?.() : undefined;
    if (isPromiseLike(ended)) ended.catch(() => {});
  } catch {}
}

function isWritableSink(value: unknown): value is WritableSink {
  return Boolean(value) && typeof (value as WritableSink).write === "function";
}

function isPromiseLike(value: unknown): value is Promise<unknown> {
  return Boolean(value) && typeof (value as Promise<unknown>).catch === "function";
}
