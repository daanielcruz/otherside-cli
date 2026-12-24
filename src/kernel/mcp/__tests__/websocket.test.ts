import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { WebSocketServer } from "ws";
import { describeConnectionFailure } from "@/kernel/mcp/client/failure.ts";
import { CLIENT_NAME, CLIENT_VERSION, PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import {
  INTERNAL_ERROR,
  METHOD_NOT_FOUND,
  registerInboundResponder,
  watchInboundNotice,
} from "@/kernel/mcp/protocol/inbound.ts";
import {
  McpConnectionClosedError,
  McpRpcError,
  type WebSocketServerConfig,
} from "@/kernel/mcp/protocol/types.ts";
import { clientCapabilities } from "@/kernel/mcp/transport/capabilities.ts";
import { WebSocketTransport } from "@/kernel/mcp/transport/websocket.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

type FixtureSocket = ServerWebSocket<undefined>;
type RpcFrame = Record<string, unknown>;

const cleanup: (() => void | Promise<void>)[] = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  jest.useRealTimers();
  mock.restore();
});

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
      if (value !== undefined) return Promise.resolve(value);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

function reply(socket: FixtureSocket, frame: RpcFrame, result: unknown): void {
  socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
}

const initializeResult = {
  protocolVersion: PROTOCOL_VERSION,
  serverInfo: { name: "local-fixture", version: "1.0.0" },
  capabilities: { tools: { listChanged: true }, resources: {}, prompts: {} },
  instructions: "Use the local fixture tools.",
};

function startFixture(
  options: {
    onMessage?: (frame: RpcFrame, socket: FixtureSocket) => boolean;
    upgradeResponse?: (request: Request) => Response | Promise<Response>;
  } = {},
) {
  const messages = inbox<RpcFrame>();
  const sockets = inbox<FixtureSocket>();
  const closed = inbox<FixtureSocket>();
  const ready = inbox<FixtureSocket>();
  const upgrades = inbox<Headers>();
  const received: RpcFrame[] = [];
  const clients: WebSocketTransport[] = [];
  const server = Bun.serve<undefined>({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      upgrades.push(new Headers(request.headers));
      if (options.upgradeResponse) return options.upgradeResponse(request);
      if (server.upgrade(request)) return;
      return new Response("WebSocket upgrade required", { status: 400 });
    },
    websocket: {
      open(socket) {
        sockets.push(socket);
      },
      close(socket) {
        closed.push(socket);
      },
      message(socket, data) {
        const frame: unknown = JSON.parse(typeof data === "string" ? data : data.toString());
        if (!isRecord(frame)) throw new Error("Expected a JSON-RPC object");
        received.push(frame);
        if (frame.method !== "initialize" && frame.method !== "notifications/initialized") {
          messages.push(frame);
        }
        if (options.onMessage?.(frame, socket)) return;
        if (frame.method === "notifications/initialized") {
          ready.push(socket);
          return;
        }
        if (frame.method === "initialize") {
          reply(socket, frame, initializeResult);
          return;
        }
        if (frame.method === "tools/list") {
          const params = isRecord(frame.params) ? frame.params : {};
          reply(
            socket,
            frame,
            params.cursor
              ? {
                  tools: [
                    {
                      name: "read",
                      description: "Read fixture data",
                      inputSchema: { type: "object" },
                    },
                  ],
                }
              : {
                  tools: [null, { name: "health", annotations: { readOnlyHint: true } }],
                  nextCursor: "tools-page-2",
                },
          );
          return;
        }
        if (frame.method === "tools/call") {
          const params = isRecord(frame.params) ? frame.params : {};
          reply(socket, frame, { content: [{ type: "text", text: JSON.stringify(params) }] });
          return;
        }
        if (frame.method === "resources/list") {
          const params = isRecord(frame.params) ? frame.params : {};
          reply(
            socket,
            frame,
            params.cursor
              ? {
                  resources: [{ uri: "fixture://second", name: "second" }],
                }
              : {
                  resources: [{ uri: "fixture://first", name: "first" }],
                  nextCursor: "resources-page-2",
                },
          );
          return;
        }
        if (frame.method === "resources/read") {
          reply(socket, frame, { contents: [{ uri: "fixture://first", text: "fixture data" }] });
          return;
        }
        if (frame.method === "resources/directory/read") {
          reply(socket, frame, {
            resources: [{ uri: "fixture://first/child", name: "child", mimeType: "text/plain" }],
            nextCursor: "directory-page-2",
          });
          return;
        }
        if (frame.method === "prompts/list") {
          const params = isRecord(frame.params) ? frame.params : {};
          reply(
            socket,
            frame,
            params.cursor
              ? {
                  prompts: [{ name: "summarize" }],
                }
              : {
                  prompts: [
                    { name: "review", arguments: [{ name: "subject" }, null] },
                    { description: "invalid" },
                  ],
                  nextCursor: "prompts-page-2",
                },
          );
          return;
        }
        if (frame.method === "prompts/get") {
          reply(socket, frame, {
            messages: [{ role: "user", content: { type: "text", text: "Review" } }],
          });
        }
      },
    },
  });
  const url = `ws://127.0.0.1:${server.port}/mcp`;
  cleanup.push(async () => {
    for (const client of clients) client.close();
    await server.stop(true);
  });
  return {
    url,
    messages,
    sockets,
    closed,
    upgrades,
    received,
    async connect(config: Partial<WebSocketServerConfig> = {}, name = "local-fixture") {
      const client = await WebSocketTransport.create(name, {
        type: "ws",
        url,
        timeout: 1000,
        ...config,
      });
      clients.push(client);
      await ready.next();
      return client;
    },
  };
}

describe("WebSocketTransport", () => {
  test("sends custom headers and initializes the shared MCP client contract", async () => {
    const fixture = startFixture();
    const client = await fixture.connect({
      headers: { Authorization: "Bearer fixture-only", "X-Fixture": "yes" },
    });
    const upgrade = await fixture.upgrades.next();
    expect(upgrade.get("authorization")).toBe("Bearer fixture-only");
    expect(upgrade.get("x-fixture")).toBe("yes");
    expect(upgrade.get("sec-websocket-protocol")).toBe("mcp");
    expect(fixture.received[0]).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: clientCapabilities(),
        clientInfo: { name: CLIENT_NAME, version: CLIENT_VERSION },
      },
    });
    expect(fixture.received[1]).toEqual({
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    });
    expect(client.serverCapabilities()).toEqual(initializeResult.capabilities);
    expect(client.serverInstructions()).toBe(initializeResult.instructions);
    expect(client.isClosed()).toBe(false);
  });

  test("paginates and caches tools, and calls health/read tools", async () => {
    const fixture = startFixture();
    const client = await fixture.connect();
    const tools = await client.listTools();
    expect(tools.map((tool) => tool.name)).toEqual(["health", "read"]);
    expect(tools[0]?.readOnlyHint).toBe(true);
    expect(await client.listTools()).toBe(tools);
    expect(
      fixture.received
        .filter((frame) => frame.method === "tools/list")
        .map((frame) => frame.params),
    ).toEqual([{}, { cursor: "tools-page-2" }]);
    expect(await client.callTool("health", undefined)).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({ name: "health", arguments: {}, _meta: { progressToken: 1 } }),
        },
      ],
    });
    expect(await client.callTool("read", { path: "fixture.txt" })).toEqual({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            name: "read",
            arguments: { path: "fixture.txt" },
            _meta: { progressToken: 2 },
          }),
        },
      ],
    });
  });

  test("paginates resources and prompts, reads resources and directory pages, and gets prompts", async () => {
    const fixture = startFixture();
    const client = await fixture.connect();
    expect(await client.listResources()).toEqual([
      { uri: "fixture://first", name: "first" },
      { uri: "fixture://second", name: "second" },
    ]);
    expect(await client.readResource("fixture://first")).toEqual({
      contents: [{ uri: "fixture://first", text: "fixture data" }],
    });
    expect(await client.listDirectory("fixture://first", { cursor: "directory-page-1" })).toEqual({
      resources: [{ uri: "fixture://first/child", name: "child", mimeType: "text/plain" }],
      nextCursor: "directory-page-2",
    });
    expect(await client.listPrompts()).toEqual([
      { name: "review", argumentNames: ["subject"] },
      { name: "summarize", argumentNames: [] },
    ]);
    expect(await client.getPrompt("review", { subject: "fixtures" })).toEqual({
      messages: [{ role: "user", content: { type: "text", text: "Review" } }],
    });
    expect(
      fixture.received
        .filter((frame) => frame.method === "resources/list")
        .map((frame) => frame.params),
    ).toEqual([{}, { cursor: "resources-page-2" }]);
    expect(
      fixture.received.find((frame) => frame.method === "resources/directory/read")?.params,
    ).toEqual({ uri: "fixture://first", cursor: "directory-page-1" });
    expect(
      fixture.received
        .filter((frame) => frame.method === "prompts/list")
        .map((frame) => frame.params),
    ).toEqual([{}, { cursor: "prompts-page-2" }]);
    expect(fixture.received.find((frame) => frame.method === "prompts/get")?.params).toEqual({
      name: "review",
      arguments: { subject: "fixtures" },
    });
  });

  test("dispatches inbound requests before correlating response ids", async () => {
    const fixture = startFixture({ onMessage: (frame) => frame.method === "tools/call" });
    const client = await fixture.connect({}, "named-server");
    const socket = await fixture.sockets.next();
    const asked = inbox<{ server: string; params: unknown; signal: AbortSignal }>();
    cleanup.push(
      registerInboundResponder("elicitation/create", async (request) => {
        asked.push(request);
        return { action: "accept", content: { approved: true } };
      }),
    );
    const call = client.callTool("health", {});
    const outgoing = await fixture.messages.next();
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: outgoing.id,
        method: "elicitation/create",
        params: { message: "Approve?" },
      }),
    );
    const inbound = await asked.next();
    expect(inbound.server).toBe("named-server");
    expect(inbound.params).toEqual({ message: "Approve?" });
    expect(inbound.signal.aborted).toBe(false);
    expect(await fixture.messages.next()).toEqual({
      jsonrpc: "2.0",
      id: outgoing.id,
      result: { action: "accept", content: { approved: true } },
    });
    reply(socket, outgoing, { healthy: true });
    expect(await call).toEqual({ healthy: true });
  });

  test("replies to unknown and failed inbound requests with shared JSON-RPC errors", async () => {
    const fixture = startFixture();
    await fixture.connect();
    const socket = await fixture.sockets.next();
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: "unknown", method: "fixture/unknown" }));
    expect(await fixture.messages.next()).toEqual({
      jsonrpc: "2.0",
      id: "unknown",
      error: { code: METHOD_NOT_FOUND, message: "Method not found: fixture/unknown" },
    });
    cleanup.push(
      registerInboundResponder("fixture/failure", async () => {
        throw new Error("fixture responder failed");
      }),
    );
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "fixture/failure" }));
    expect(await fixture.messages.next()).toEqual({
      jsonrpc: "2.0",
      id: 0,
      error: { code: INTERNAL_ERROR, message: "fixture responder failed" },
    });
  });

  test("dispatches inbound notices and sends announcements without request ids", async () => {
    const fixture = startFixture();
    const client = await fixture.connect({}, "notice-server");
    const socket = await fixture.sockets.next();
    const notices = inbox<{ server: string; params: unknown }>();
    cleanup.push(
      watchInboundNotice("notifications/tools/list_changed", (notice) => notices.push(notice)),
    );
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/tools/list_changed",
        params: { revision: 2 },
      }),
    );
    socket.send(JSON.stringify({ jsonrpc: "2.0", method: "fixture/unwatched" }));
    expect(await notices.next()).toEqual({ server: "notice-server", params: { revision: 2 } });
    client.announce("notifications/roots/list_changed", {});
    expect(await fixture.messages.next()).toEqual({
      jsonrpc: "2.0",
      method: "notifications/roots/list_changed",
      params: {},
    });
    expect(await client.callTool("health", {})).toBeDefined();
  });

  test("correlates out-of-order responses and preserves RPC errors", async () => {
    const fixture = startFixture({ onMessage: (frame) => frame.method === "tools/call" });
    const client = await fixture.connect();
    const socket = await fixture.sockets.next();
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener");
    const first = client.callTool("first", {}, { signal: controller.signal });
    const second = client.callTool("second", {});
    const firstFrame = await fixture.messages.next();
    const secondFrame = await fixture.messages.next();
    reply(socket, secondFrame, { order: 2 });
    socket.send(
      JSON.stringify({
        jsonrpc: "2.0",
        id: firstFrame.id,
        error: { code: -32602, message: "bad arguments" },
      }),
    );
    expect(await second).toEqual({ order: 2 });
    const error = await first.catch((error: unknown) => error);
    expect(error).toBeInstanceOf(McpRpcError);
    expect(error).toMatchObject({ method: "tools/call", code: -32602 });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(client.isClosed()).toBe(false);
  });

  test("cleans up a failed send without closing the usable connection", async () => {
    const fixture = startFixture();
    const client = await fixture.connect();
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener");
    const args: Record<string, unknown> = {};
    args.circular = args;
    await expect(client.callTool("invalid", args, { signal: controller.signal })).rejects.toThrow();
    expect(remove).toHaveBeenCalledTimes(1);
    controller.abort();
    expect((await client.listTools()).length).toBe(2);
    expect(fixture.received.some((frame) => frame.method === "tools/call")).toBe(false);
    expect(fixture.received.some((frame) => frame.method === "notifications/cancelled")).toBe(
      false,
    );
    expect(client.isClosed()).toBe(false);
  });

  test("accepts JSON-RPC replies carried by binary WebSocket frames", async () => {
    const fixture = startFixture({
      onMessage(frame, socket) {
        if (frame.method !== "tools/call") return false;
        socket.send(
          Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { healthy: true } })),
        );
        return true;
      },
    });
    const client = await fixture.connect();
    expect(await client.callTool("health", {})).toEqual({ healthy: true });
  });

  test("times out a tool call at the server's timeout, removes abort listeners and ignores late responses", async () => {
    const fixture = startFixture({ onMessage: (frame) => frame.method === "tools/call" });
    const client = await fixture.connect({ timeout: 1000 });
    const socket = await fixture.sockets.next();
    jest.useFakeTimers();
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: controller.signal });
    const frame = await fixture.messages.next();
    jest.advanceTimersByTime(999);
    expect(remove).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await expect(call).rejects.toThrow("timed out after 1s (total limit)");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await fixture.messages.next()).toMatchObject({
      method: "notifications/cancelled",
      params: { requestId: frame.id },
    });
    reply(socket, frame, { late: true });
    expect((await client.listTools()).length).toBe(2);
    expect(client.isClosed()).toBe(false);
  });

  test("aborts in-flight calls without closing the connection", async () => {
    const fixture = startFixture({ onMessage: (frame) => frame.method === "tools/call" });
    const client = await fixture.connect();
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: controller.signal });
    const frame = await fixture.messages.next();
    controller.abort();
    await expect(call).rejects.toBeInstanceOf(AbortError);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(await fixture.messages.next()).toMatchObject({
      method: "notifications/cancelled",
      params: { requestId: frame.id },
    });
    expect((await client.listTools()).length).toBe(2);
  });

  test("refuses pre-aborted calls without sending them and drops listeners on success", async () => {
    const fixture = startFixture();
    const client = await fixture.connect();
    const aborted = new AbortController();
    aborted.abort();
    await expect(client.callTool("health", {}, { signal: aborted.signal })).rejects.toBeInstanceOf(
      AbortError,
    );
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener");
    await client.callTool("health", {}, { signal: controller.signal });
    expect(remove).toHaveBeenCalledTimes(1);
    controller.abort();
    await client.listResources();
    expect(fixture.received.filter((frame) => frame.method === "tools/call")).toHaveLength(1);
    expect(fixture.received.some((frame) => frame.method === "notifications/cancelled")).toBe(
      false,
    );
  });

  test("close rejects all pending work, aborts inbound handlers and releases only its socket", async () => {
    const fixture = startFixture({ onMessage: (frame) => frame.method === "tools/call" });
    const client = await fixture.connect();
    const socket = await fixture.sockets.next();
    const other = await fixture.connect();
    const asked = inbox<AbortSignal>();
    const answer = Promise.withResolvers<unknown>();
    cleanup.push(
      registerInboundResponder("fixture/pending", async ({ signal }) => {
        asked.push(signal);
        return answer.promise;
      }),
    );
    socket.send(JSON.stringify({ jsonrpc: "2.0", id: "pending", method: "fixture/pending" }));
    const signal = await asked.next();
    const controller = new AbortController();
    const remove = spyOn(controller.signal, "removeEventListener");
    const calls = [
      client.callTool("first", {}, { signal: controller.signal }),
      client.callTool("second", {}),
    ];
    const settled = Promise.allSettled(calls);
    await fixture.messages.next();
    await fixture.messages.next();
    client.close();
    client.close();
    expect(client.isClosed()).toBe(true);
    expect(signal.aborted).toBe(true);
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await settled).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(await fixture.closed.next()).toBe(socket);
    answer.resolve({ late: true });
    await expect(client.listTools()).rejects.toThrow("closed");
    await expect(client.readResource("fixture://first")).rejects.toThrow("closed");
    expect(() => client.announce("fixture/ignored", {})).not.toThrow();
    expect((await other.listTools()).length).toBe(2);
    expect(fixture.received.some((frame) => frame.id === "pending")).toBe(false);
    expect(other.isClosed()).toBe(false);
  });

  test("remote close rejects pending calls and makes cached tools unavailable", async () => {
    const fixture = startFixture({ onMessage: (frame) => frame.method === "tools/call" });
    const client = await fixture.connect();
    const socket = await fixture.sockets.next();
    await client.listTools();
    const call = client.callTool("blocked", {});
    socket.close();
    await expect(call).rejects.toThrow("connection closed");
    expect(client.isClosed()).toBe(true);
    await expect(client.listTools()).rejects.toThrow("closed");
  });

  test("rejects malformed responses and ignores unrelated malformed frames", async () => {
    const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    server.on("connection", (socket) => {
      socket.on("message", (data) => {
        const frame: unknown = JSON.parse(data.toString());
        if (!isRecord(frame)) throw new Error("Expected a JSON-RPC object");
        if (frame.method === "tools/call") {
          socket.send("not JSON");
          socket.send("null");
          socket.send("[]");
          socket.send(JSON.stringify({ jsonrpc: "2.0", id: 9999, result: {} }));
          socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id }));
        } else if (frame.method === "initialize" || frame.method === "tools/list") {
          const result =
            frame.method === "initialize"
              ? initializeResult
              : { tools: [{ name: "health" }, { name: "read" }] };
          socket.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result }));
        }
      });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fixture has no TCP port");
    const client = await WebSocketTransport.create("local-fixture", {
      type: "ws",
      url: `ws://127.0.0.1:${address.port}/mcp`,
      timeout: 1_000,
    });
    cleanup.push(() => client.close());
    await expect(client.callTool("health", {})).rejects.toThrow("invalid response");
    expect((await client.listTools()).length).toBe(2);
  });

  test.each([
    null,
    {},
    { ...initializeResult, capabilities: [] },
  ])("rejects an invalid initialize result (%j) and closes the owned socket", async (result) => {
    const fixture = startFixture({
      onMessage(frame, socket) {
        if (frame.method !== "initialize") return false;
        reply(socket, frame, result);
        return true;
      },
    });
    await expect(fixture.connect()).rejects.toThrow("invalid initialize response");
    expect(await fixture.closed.next()).toBe(await fixture.sockets.next());
    expect(fixture.received.some((frame) => frame.method === "notifications/initialized")).toBe(
      false,
    );
  });

  test("initialize RPC errors reject creation and leave a separate connection usable", async () => {
    let initializations = 0;
    const fixture = startFixture({
      onMessage(frame, socket) {
        if (frame.method !== "initialize" || ++initializations === 1) return false;
        socket.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: frame.id,
            error: { code: -32603, message: "initialize rejected" },
          }),
        );
        return true;
      },
    });
    const healthy = await fixture.connect();
    const healthySocket = await fixture.sockets.next();
    await expect(fixture.connect()).rejects.toBeInstanceOf(McpRpcError);
    const failedSocket = await fixture.sockets.next();
    expect(await fixture.closed.next()).toBe(failedSocket);
    expect(failedSocket).not.toBe(healthySocket);
    expect((await healthy.listTools()).length).toBe(2);
    expect(healthy.isClosed()).toBe(false);
  });

  test("times out a silent initialize and closes its socket", async () => {
    const initialized = inbox<boolean>();
    const fixture = startFixture({
      onMessage(frame) {
        if (frame.method !== "initialize") return false;
        initialized.push(true);
        return true;
      },
    });
    jest.useFakeTimers();
    const connecting = fixture.connect({ timeout: 1000 });
    await initialized.next();
    jest.advanceTimersByTime(1000);
    await expect(connecting).rejects.toThrow("initialize` timed out");
    expect(await fixture.closed.next()).toBe(await fixture.sockets.next());
  });

  test("rejects a server that closes during initialize without hanging", async () => {
    const fixture = startFixture({
      onMessage(frame, socket) {
        if (frame.method !== "initialize") return false;
        socket.close();
        return true;
      },
    });
    const error = await fixture.connect().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(McpConnectionClosedError);
    expect(describeConnectionFailure("local-fixture", error)).toEqual({
      code: "CONNECTION_CLOSED",
      message: "Connection closed",
    });
  });

  test("rejects an unauthorized upgrade without reading credentials", async () => {
    const metadataUrl = "http://127.0.0.1/fixture-metadata";
    const fixture = startFixture({
      upgradeResponse: () =>
        new Response("Unauthorized", {
          status: 401,
          headers: { "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"` },
        }),
    });
    const error = await fixture.connect().catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ message: expect.stringMatching(/WebSocket|401/i) });
    expect(fixture.received).toHaveLength(0);
  });

  test("rejects invalid upgrade responses without hanging", async () => {
    const fixture = startFixture({
      upgradeResponse: () => new Response("Not a WebSocket", { status: 200 }),
    });
    await expect(fixture.connect()).rejects.toThrow(/handshake|200|WebSocket/i);
  });

  test("times out a stalled upgrade and does not wait for the server response", async () => {
    const response = Promise.withResolvers<Response>();
    const fixture = startFixture({ upgradeResponse: () => response.promise });
    jest.useFakeTimers();
    try {
      const connecting = fixture.connect({ timeout: 1000 });
      await fixture.upgrades.next();
      jest.advanceTimersByTime(1000);
      await expect(connecting).rejects.toThrow("connect timed out after 1000ms");
    } finally {
      response.resolve(new Response("Stopped", { status: 503 }));
    }
  });

  test("rejects a refused loopback connection without hanging", async () => {
    const fixture = startFixture();
    // Reserve a local port, then stop only this fixture before attempting it.
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
    const url = `ws://127.0.0.1:${server.port}/mcp`;
    await server.stop(true);
    await expect(
      WebSocketTransport.create("refused", { type: "ws", url, timeout: 1000 }),
    ).rejects.toThrow();
    expect(fixture.received).toHaveLength(0);
  });

  test.each([
    "not a URL",
    "http://127.0.0.1/mcp",
    "file:///fixture",
  ])("rejects invalid URLs before opening a socket (%s)", async (url) => {
    await expect(WebSocketTransport.create("invalid", { type: "ws", url })).rejects.toThrow();
  });
});
