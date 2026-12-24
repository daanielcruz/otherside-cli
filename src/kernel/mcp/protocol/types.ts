export interface McpOAuthConfig {
  clientId?: string;
  callbackPort?: number;
  scope?: string;
  scopes?: string;
}

export interface StdioServerConfig {
  type: "stdio";
  timeout?: number;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpServerConfig {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  oauthScopes?: string;
  oauth?: McpOAuthConfig;
  timeout?: number;
}

export interface SseServerConfig {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
  oauthScopes?: string;
  oauth?: McpOAuthConfig;
  timeout?: number;
}

export interface WebSocketServerConfig {
  type: "ws";
  url: string;
  headers?: Record<string, string>;
  oauthScopes?: string;
  oauth?: McpOAuthConfig;
  timeout?: number;
}

export type McpServerConfig =
  | StdioServerConfig
  | HttpServerConfig
  | SseServerConfig
  | WebSocketServerConfig;

export type McpServerSpec = string | { [name: string]: McpServerConfig };

export type RemoteServerConfig = HttpServerConfig | SseServerConfig;

/**
 * Enterprise allow/deny-list entry for `policySettings` (managed-settings.json)
 * MCP server policy. Exactly one of the three matchers is present:
 * - `serverName`: matches the server's key in the merged mcpServers map.
 * - `serverCommand`: matches a stdio server's full `[command, ...args]` array
 *   element-for-element.
 * - `serverUrl`: matches a remote (http/sse) server's URL, with `*` wildcards.
 * Allowed/denied MCP server entry schema.
 */
export type McpServerPolicyEntry =
  | { serverName: string }
  | { serverCommand: string[] }
  | { serverUrl: string };

export type McpTransport = McpServerConfig["type"];

export interface McpJsonConfig {
  mcpServers: Record<string, McpServerConfig>;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpResourceInfo {
  uri?: string;
  name?: string;
  description?: string;
  mimeType?: string;
}

/** Direct child of a directory resource (`resources/directory/read`). */
export interface McpDirectoryEntry {
  uri: string;
  name: string;
  mimeType?: string;
}

export interface McpDirectoryListPage {
  resources: McpDirectoryEntry[];
  nextCursor?: string;
}

/**
 * Server capabilities advertised in the `initialize` result.
 * `resources` present (object or true) means the server supports resource tools.
 * Directory listing is gated separately via the skills extension's `directoryRead`.
 */
export interface McpServerCapabilities {
  resources?: boolean | { subscribe?: boolean; listChanged?: boolean; [key: string]: unknown };
  tools?: boolean | { listChanged?: boolean; [key: string]: unknown };
  prompts?: boolean | { listChanged?: boolean; [key: string]: unknown };
  extensions?: Record<string, unknown>;
  experimental?: Record<string, unknown>;
  [key: string]: unknown;
}

/** MCP skills extension URI used for directoryRead. */
export const MCP_SKILLS_EXTENSION_URI = "io.modelcontextprotocol/skills";

/** JSON-RPC Invalid params. */
export const MCP_INVALID_PARAMS = -32602;

/** Cap pages walked for `resources/directory/read` pagination. */
export const MAX_DIRECTORY_PAGES = 20;

/** Tool output character bound for MCP resource tools. */
export const MAX_MCP_RESOURCE_OUTPUT_CHARS = 100_000;

export type McpServerStatus =
  | "disabled"
  | "connected"
  | "failed"
  | "needs-auth"
  | "pending"
  | "untrusted";

/** What a server's 401 asked for: where its protected resource metadata lives, and the scope it wants. */
export interface McpAuthChallenge {
  resourceMetadataUrl: string | null;
  scope: string | null;
}

export interface McpServerInspection {
  status: McpServerStatus;
  statusText: string;
  tools: McpToolInfo[];
  /** Connected, but the tools/list call itself failed. */
  toolsError?: boolean;
  error: string | null;
  /** The challenge behind a needs-auth status, carried into the sign-in it prompts. */
  authChallenge?: McpAuthChallenge;
  /** What the connected server tells its clients about itself. */
  instructions?: string;
}

/** What a server reports about a tool call still running. */
export interface McpToolProgress {
  progress: number;
  total?: number;
  message?: string;
}

export interface McpCallToolOptions {
  /** Ends the call when the turn that started it ends. Absent = only the call's own budget applies. */
  signal?: AbortSignal | undefined;
  /** Hears each progress report the server sends for this call. */
  onProgress?: ((progress: McpToolProgress) => void) | undefined;
}

export interface McpPromptInfo {
  name: string;
  description?: string;
  /** Declared in order; a call zips its positional arguments onto these. */
  argumentNames: string[];
}

export interface McpClient {
  listTools(): Promise<McpToolInfo[]>;
  callTool(name: string, args: unknown, options?: McpCallToolOptions): Promise<unknown>;
  listResources(): Promise<McpResourceInfo[]>;
  readResource(uri: string): Promise<unknown>;
  /** One page of `resources/directory/read`. Pagination is the caller's concern. */
  listDirectory(uri: string, options?: { cursor?: string }): Promise<McpDirectoryListPage>;
  listPrompts(): Promise<McpPromptInfo[]>;
  /** `prompts/get`, whose result carries the messages the prompt expands to. */
  getPrompt(name: string, args: Record<string, string>): Promise<unknown>;
  serverCapabilities(): McpServerCapabilities | null;
  serverInstructions(): string | null;
  /**
   * Tells the server something changed on our side. It is fire-and-forget by the
   * protocol's own shape — a notification carries no id and gets no reply.
   */
  announce(method: string, params: unknown): void;
  isClosed(): boolean;
  close(): void;
}

/** What whoever opens a connection hears from it while it lives. */
export interface McpConnectionHooks {
  /** Runs once when the connection ends, whichever side ended it. */
  onClosed(): void;
}

export const UNOBSERVED_CONNECTION: McpConnectionHooks = { onClosed: () => {} };

/** JSON-RPC error raised by MCP transports, preserving the numeric code. */
export class McpRpcError extends Error {
  readonly code: number;
  readonly method: string;

  constructor(method: string, error: { code?: number; message?: string; [key: string]: unknown }) {
    super(`MCP \`${method}\` error: ${JSON.stringify(error)}`);
    this.name = "McpRpcError";
    this.method = method;
    this.code = typeof error.code === "number" ? error.code : 0;
  }
}

/** A server answered over HTTP with a status other than success; the status says what kind of failure. */
export class McpHttpError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = "McpHttpError";
    this.status = status;
  }
}

/** A connection that ended while a request on it was still waiting, or before one could be sent. */
export class McpConnectionClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConnectionClosedError";
  }
}

/** A server that did not answer in time. Named like the runtime's own deadline errors. */
export class McpTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params: unknown;
}

export interface JsonRpcResponse {
  jsonrpc?: "2.0";
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export class UnauthorizedError extends Error {
  readonly challenge: McpAuthChallenge;

  constructor(options: { message: string; challenge: McpAuthChallenge }) {
    super(options.message);
    this.name = "UnauthorizedError";
    this.challenge = options.challenge;
  }
}
