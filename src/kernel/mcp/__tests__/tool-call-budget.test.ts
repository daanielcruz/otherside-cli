import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import { watchInboundNotice } from "@/kernel/mcp/protocol/inbound.ts";
import { RequestDeadline } from "@/kernel/mcp/protocol/request-deadline.ts";
import { toolCallLimits } from "@/kernel/mcp/protocol/tool-call-budget.ts";
import type { McpClient, McpToolProgress } from "@/kernel/mcp/protocol/types.ts";
import { HttpTransport } from "@/kernel/mcp/transport/http.ts";
import { StdioTransport } from "@/kernel/mcp/transport/stdio.ts";
import { stopAllProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

type RpcFrame = Record<string, unknown>;

const TIMEOUT_ENV = ["MCP_TOOL_TIMEOUT", "CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT"] as const;
const savedEnv = new Map(TIMEOUT_ENV.map((key) => [key, process.env[key]]));
const cleanup: (() => void | Promise<void>)[] = [];
const initializeResult = {
  protocolVersion: PROTOCOL_VERSION,
  serverInfo: { name: "slow-tool-fixture", version: "1" },
  capabilities: { tools: {} },
};
const finished = { content: [{ type: "text", text: "transcript ready" }] };
const REQUEST_TIMEOUT_PAST_MS = 45_001;

afterEach(async () => {
  // Closing a client stops its process on timers. They need the real clock to the end:
  // one the next test's fake clock took over would leave the stop unfinished for good.
  jest.useRealTimers();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  await stopAllProcessGroups();
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  mock.restore();
});

function setEnv(values: Partial<Record<(typeof TIMEOUT_ENV)[number], string>>): void {
  for (const key of TIMEOUT_ENV) delete process.env[key];
  Object.assign(process.env, values);
}

function inbox<T>() {
  const values: T[] = [];
  const waiters: ((value: T) => void)[] = [];
  return {
    push(value: T): void {
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else values.push(value);
    },
    next(): Promise<T> {
      const value = values.shift();
      return value === undefined
        ? new Promise((resolve) => waiters.push(resolve))
        : Promise.resolve(value);
    },
  };
}

/** Whether a promise has settled, read without waiting on it. */
function tracked<T>(promise: Promise<T>): { settled(): boolean; promise: Promise<T> } {
  let settled = false;
  promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  return { settled: () => settled, promise };
}

/** Lets every callback the clock just released run to its end. */
function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** Polls on the event loop, since the clock itself is held by the test. */
async function eventually(condition: () => boolean, what: string): Promise<void> {
  const deadline = process.hrtime.bigint() + 4_000_000_000n;
  while (!condition()) {
    if (process.hrtime.bigint() > deadline) throw new Error(`timed out waiting for ${what}`);
    await flush();
  }
}

describe("tool call limits", () => {
  test("a local server's call runs under the long total and may stay silent for 30 minutes", () => {
    setEnv({});
    expect(toolCallLimits({ type: "stdio" })).toEqual({ totalMs: 100_000_000, idleMs: 1_800_000 });
  });

  test.each([
    "http",
    "sse",
    "ws",
  ] as const)("a remote server's call may stay silent for 5 minutes (%s)", (type) => {
    setEnv({});
    expect(toolCallLimits({ type })).toEqual({ totalMs: 100_000_000, idleMs: 300_000 });
  });

  test("MCP_TOOL_TIMEOUT sets the total", () => {
    setEnv({ MCP_TOOL_TIMEOUT: "3600000" });
    expect(toolCallLimits({ type: "stdio" }).totalMs).toBe(3_600_000);
  });

  test.each(["abc", "0", "-5"])("an unusable MCP_TOOL_TIMEOUT leaves the default (%s)", (value) => {
    setEnv({ MCP_TOOL_TIMEOUT: value });
    expect(toolCallLimits({ type: "stdio" }).totalMs).toBe(100_000_000);
  });

  test("a total is at least one second and at most the longest timer", () => {
    setEnv({ MCP_TOOL_TIMEOUT: "500" });
    expect(toolCallLimits({ type: "stdio" }).totalMs).toBe(1_000);
    setEnv({ MCP_TOOL_TIMEOUT: "9999999999" });
    expect(toolCallLimits({ type: "stdio" }).totalMs).toBe(2_147_483_647);
  });

  test("the server's own timeout outranks MCP_TOOL_TIMEOUT and is never cut short by silence", () => {
    setEnv({ MCP_TOOL_TIMEOUT: "3600000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "2000" });
    expect(toolCallLimits({ type: "http", timeout: 60_000 })).toEqual({
      totalMs: 60_000,
      idleMs: null,
    });
  });

  test("a server timeout below one second is ignored", () => {
    setEnv({ MCP_TOOL_TIMEOUT: "120000" });
    expect(toolCallLimits({ type: "stdio", timeout: 999 }).totalMs).toBe(120_000);
  });

  test("CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT sets the idle limit, at least one second", () => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "60000" });
    expect(toolCallLimits({ type: "stdio" }).idleMs).toBe(60_000);
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "10" });
    expect(toolCallLimits({ type: "http" }).idleMs).toBe(1_000);
  });

  test.each(["0", "-1"])("an idle limit of zero or less turns it off (%s)", (value) => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: value });
    expect(toolCallLimits({ type: "http" }).idleMs).toBeNull();
  });

  test("an idle limit at or past the total never applies", () => {
    setEnv({ MCP_TOOL_TIMEOUT: "60000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "120000" });
    expect(toolCallLimits({ type: "stdio" })).toEqual({ totalMs: 60_000, idleMs: null });
  });
});

/**
 * A local server whose tool call runs until the test says it is done. It
 * reports progress on `fixture/progress`, answers on `fixture/finish`, and
 * never answers `prompts/get`.
 */
function startSlowStdioServer() {
  const received = inbox<string>();
  cleanup.push(
    watchInboundNotice("fixture/received", ({ params }) => {
      if (isRecord(params) && typeof params.method === "string") received.push(params.method);
    }),
  );
  const clients: McpClient[] = [];
  cleanup.push(() => {
    for (const client of clients) client.close();
  });
  const script = `
    let buffer = "";
    let call = null;
    const send = (frame) => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
    for await (const chunk of Bun.stdin.stream()) {
      buffer += new TextDecoder().decode(chunk);
      let newline;
      while ((newline = buffer.indexOf("\\n")) >= 0) {
        const frame = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        send({ method: "fixture/received", params: { method: frame.method } });
        if (frame.method === "initialize") send({ id: frame.id, result: ${JSON.stringify(initializeResult)} });
        else if (frame.method === "tools/call") call = frame;
        else if (frame.method === "fixture/progress") send({ method: "notifications/progress", params: { progressToken: call.params._meta.progressToken, progress: frame.params.progress, total: 4, message: "transcribing" } });
        else if (frame.method === "fixture/finish") send({ id: call.id, result: ${JSON.stringify(finished)} });
        else if (frame.id !== undefined && frame.method !== "prompts/get") send({ id: frame.id, result: { tools: [] } });
      }
    }
  `;
  return {
    received,
    async connect(timeout?: number): Promise<McpClient> {
      const client = await StdioTransport.spawn(
        {
          type: "stdio",
          command: process.execPath,
          args: ["--no-env-file", "-e", script],
          env: { BASH_ENV: "", ENV: "" },
          ...(timeout === undefined ? {} : { timeout }),
        },
        "slow-stdio-fixture",
      );
      clients.push(client);
      return client;
    },
  };
}

async function untilReceived(source: { next(): Promise<string> }, method: string): Promise<void> {
  while ((await source.next()) !== method) {}
}

describe("a tool call over stdio", () => {
  test("completes past the request timeout while the server works", async () => {
    setEnv({});
    const fixture = startSlowStdioServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}));
    await untilReceived(fixture.received, "tools/call");
    jest.advanceTimersByTime(REQUEST_TIMEOUT_PAST_MS);
    await flush();
    expect(call.settled()).toBe(false);
    client.announce("fixture/finish", {});
    expect(await call.promise).toEqual(finished);
  });

  test("ends a silent call at the idle limit, naming it", async () => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "2000" });
    const fixture = startSlowStdioServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = client.callTool("transcribe", {});
    await untilReceived(fixture.received, "tools/call");
    jest.advanceTimersByTime(2_000);
    await expect(call).rejects.toThrow(
      "timed out after 2s with no response or progress (idle limit)",
    );
    expect(client.isClosed()).toBe(false);
  });

  test("each progress report restarts the idle wait and reaches the caller", async () => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "2000" });
    const fixture = startSlowStdioServer();
    const client = await fixture.connect();
    const reports = inbox<McpToolProgress>();
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}, { onProgress: reports.push }));
    await untilReceived(fixture.received, "tools/call");
    jest.advanceTimersByTime(1_500);
    client.announce("fixture/progress", { progress: 1 });
    expect(await reports.next()).toEqual({ progress: 1, total: 4, message: "transcribing" });
    jest.advanceTimersByTime(1_500);
    await flush();
    expect(call.settled()).toBe(false);
    jest.advanceTimersByTime(500);
    await expect(call.promise).rejects.toThrow("(idle limit)");
  });

  test("ends the call at MCP_TOOL_TIMEOUT, naming the total limit", async () => {
    setEnv({ MCP_TOOL_TIMEOUT: "60000", CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "0" });
    const fixture = startSlowStdioServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}));
    await untilReceived(fixture.received, "tools/call");
    jest.advanceTimersByTime(59_999);
    await flush();
    expect(call.settled()).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(call.promise).rejects.toThrow("timed out after 1m (total limit)");
  });

  test("ends the call at the server's own timeout, which outranks MCP_TOOL_TIMEOUT", async () => {
    setEnv({ MCP_TOOL_TIMEOUT: "3600000" });
    const fixture = startSlowStdioServer();
    const client = await fixture.connect(50_000);
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}));
    await untilReceived(fixture.received, "tools/call");
    jest.advanceTimersByTime(49_999);
    await flush();
    expect(call.settled()).toBe(false);
    jest.advanceTimersByTime(1);
    await expect(call.promise).rejects.toThrow("timed out after 50s (total limit)");
  });

  test("any other request keeps the request timeout", async () => {
    setEnv({});
    const fixture = startSlowStdioServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}));
    await untilReceived(fixture.received, "tools/call");
    const prompt = client.getPrompt("summary", {});
    await untilReceived(fixture.received, "prompts/get");
    jest.advanceTimersByTime(45_000);
    await expect(prompt).rejects.toThrow("MCP request `prompts/get` timed out after 45s");
    expect(call.settled()).toBe(false);
  });

  test("the turn's signal ends the call at once", async () => {
    setEnv({});
    const fixture = startSlowStdioServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const turn = new AbortController();
    const call = client.callTool("transcribe", {}, { signal: turn.signal });
    await untilReceived(fixture.received, "tools/call");
    turn.abort();
    await expect(call).rejects.toBeInstanceOf(AbortError);
    expect(client.isClosed()).toBe(false);
  });
});

interface StreamedCall {
  frame: RpcFrame;
  send(frame: object): void;
  ping(): void;
  finish(result: unknown): void;
}

/** A remote server whose tool call answers on an event stream the test drives. */
function startSlowHttpServer() {
  const calls = inbox<StreamedCall>();
  const open: StreamedCall[] = [];
  const clients: McpClient[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "GET") return new Response(null, { status: 405 });
      const frame: unknown = await request.json();
      if (!isRecord(frame)) return new Response("Invalid JSON-RPC", { status: 400 });
      if (frame.id === undefined) return new Response(null, { status: 202 });
      if (frame.method !== "tools/call") {
        const result = frame.method === "initialize" ? initializeResult : { tools: [] };
        return Response.json({ jsonrpc: "2.0", id: frame.id, result });
      }
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          const write = (text: string): void => {
            try {
              controller.enqueue(encoder.encode(text));
            } catch {}
          };
          const call: StreamedCall = {
            frame,
            send: (message) => write(`event: message\ndata: ${JSON.stringify(message)}\n\n`),
            ping: () => write(": ping\n\n"),
            finish(result) {
              call.send({ jsonrpc: "2.0", id: frame.id, result });
              try {
                controller.close();
              } catch {}
            },
          };
          open.push(call);
          calls.push(call);
        },
      });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  cleanup.push(async () => {
    for (const client of clients) client.close();
    for (const call of open) call.finish(null);
    await server.stop(true);
  });
  return {
    calls,
    async connect(): Promise<McpClient> {
      const client = await HttpTransport.create("slow-http-fixture", {
        type: "http",
        url: `http://127.0.0.1:${server.port}/mcp`,
        headers: { Authorization: "Bearer fixture-only" },
      });
      clients.push(client);
      return client;
    },
  };
}

function progressFor(call: StreamedCall, progress: number): object {
  const meta = isRecord(call.frame.params) ? call.frame.params._meta : undefined;
  const progressToken = isRecord(meta) ? meta.progressToken : undefined;
  return {
    jsonrpc: "2.0",
    method: "notifications/progress",
    params: { progressToken, progress, total: 4 },
  };
}

describe("a tool call over HTTP", () => {
  test("completes past the request timeout while its stream stays open", async () => {
    setEnv({});
    const fixture = startSlowHttpServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}));
    const streamed = await fixture.calls.next();
    jest.advanceTimersByTime(REQUEST_TIMEOUT_PAST_MS);
    await flush();
    expect(call.settled()).toBe(false);
    streamed.finish(finished);
    expect(await call.promise).toEqual(finished);
  });

  test("ends a silent call at the idle limit, naming it", async () => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "2000" });
    const fixture = startSlowHttpServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = client.callTool("transcribe", {});
    await fixture.calls.next();
    jest.advanceTimersByTime(2_000);
    await expect(call).rejects.toThrow(
      "timed out after 2s with no response or progress (idle limit)",
    );
    expect(client.isClosed()).toBe(false);
  });

  test("keep-alives on the call's own stream restart the idle wait", async () => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "2000" });
    const fixture = startSlowHttpServer();
    const client = await fixture.connect();
    const signsOfLife = spyOn(RequestDeadline.prototype, "touch");
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}));
    const streamed = await fixture.calls.next();
    const before = signsOfLife.mock.calls.length;
    jest.advanceTimersByTime(1_500);
    streamed.ping();
    await eventually(() => signsOfLife.mock.calls.length > before, "the keep-alive to arrive");
    jest.advanceTimersByTime(1_500);
    await flush();
    expect(call.settled()).toBe(false);
    streamed.finish(finished);
    expect(await call.promise).toEqual(finished);
  });

  test("progress on the call's stream restarts the idle wait and reaches the caller", async () => {
    setEnv({ CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: "2000" });
    const fixture = startSlowHttpServer();
    const client = await fixture.connect();
    const reports = inbox<McpToolProgress>();
    jest.useFakeTimers();
    const call = tracked(client.callTool("transcribe", {}, { onProgress: reports.push }));
    const streamed = await fixture.calls.next();
    jest.advanceTimersByTime(1_500);
    streamed.send(progressFor(streamed, 2));
    expect(await reports.next()).toEqual({ progress: 2, total: 4 });
    jest.advanceTimersByTime(1_500);
    await flush();
    expect(call.settled()).toBe(false);
    jest.advanceTimersByTime(500);
    await expect(call.promise).rejects.toThrow("(idle limit)");
  });

  test("the turn's signal ends the call at once", async () => {
    setEnv({});
    const fixture = startSlowHttpServer();
    const client = await fixture.connect();
    jest.useFakeTimers();
    const turn = new AbortController();
    const call = client.callTool("transcribe", {}, { signal: turn.signal });
    await fixture.calls.next();
    turn.abort();
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
    expect(client.isClosed()).toBe(false);
  });
});
