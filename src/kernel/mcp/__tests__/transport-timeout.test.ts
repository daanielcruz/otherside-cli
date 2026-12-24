import { afterEach, describe, expect, jest, mock, spyOn, test } from "bun:test";
import { effectiveMcpTimeoutMs, PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import { registerInboundResponder, watchInboundNotice } from "@/kernel/mcp/protocol/inbound.ts";
import type { McpClient } from "@/kernel/mcp/protocol/types.ts";
import { HttpTransport } from "@/kernel/mcp/transport/http.ts";
import { SseTransport } from "@/kernel/mcp/transport/sse.ts";
import { StdioTransport } from "@/kernel/mcp/transport/stdio.ts";
import { stopAllProcessGroups } from "@/kernel/std/proc/process-groups/index.ts";
import { AbortError } from "@/kernel/std/stream/abort.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

type RpcFrame = Record<string, unknown>;
const cleanup: (() => void | Promise<void>)[] = [];
const manualHeaders = { Authorization: "Bearer fixture-only" };
const initializeResult = {
  protocolVersion: PROTOCOL_VERSION,
  serverInfo: { name: "timeout-fixture", version: "1" },
  capabilities: { tools: {} },
};

afterEach(async () => {
  // Closing a client stops its process on timers. They need the real clock to the end:
  // one the next test's fake clock took over would leave the stop unfinished for good.
  jest.useRealTimers();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  await stopAllProcessGroups();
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
      return value === undefined
        ? new Promise((resolve) => waiters.push(resolve))
        : Promise.resolve(value);
    },
  };
}

function startHttpFixture(options: { blockInitialize?: boolean; streamResponse?: boolean } = {}) {
  const received = inbox<RpcFrame>();
  const requests: RpcFrame[] = [];
  const releases: (() => void)[] = [];
  const clients: McpClient[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      // This server offers no stream of its own messages.
      if (request.method === "GET") return new Response(null, { status: 405 });
      const frame: unknown = await request.json();
      if (!isRecord(frame)) return new Response("Invalid JSON-RPC", { status: 400 });
      requests.push(frame);
      received.push(frame);
      if (
        (options.blockInitialize && frame.method === "initialize") ||
        frame.method === "tools/call" ||
        frame.method === "fixture/blocked"
      ) {
        if (options.streamResponse) {
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("event: message\ndata: "));
              releases.push(() => {
                try {
                  controller.close();
                } catch {}
              });
            },
          });
          return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
        }
        return new Promise<Response>((resolve) =>
          releases.push(() => resolve(new Response("Stopped", { status: 503 }))),
        );
      }
      if (frame.id === undefined) return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: "2.0",
        id: frame.id,
        result: frame.method === "initialize" ? initializeResult : { tools: [{ name: "health" }] },
      });
    },
  });
  cleanup.push(async () => {
    for (const client of clients) client.close();
    for (const release of releases) release();
    await server.stop(true);
  });
  return {
    received,
    requests,
    async connect(timeout = 1000) {
      const client = await HttpTransport.create("http-timeout-fixture", {
        type: "http",
        url: `http://127.0.0.1:${server.port}/mcp`,
        headers: manualHeaders,
        timeout,
      });
      clients.push(client);
      return client;
    },
  };
}

interface SseSession {
  send(frame: object): void;
  end(): void;
}

function startSseFixture(
  options: { omitEndpoint?: boolean; blockInitialize?: boolean; blockPost?: boolean } = {},
) {
  const received = inbox<RpcFrame>();
  const opened = inbox<SseSession>();
  const sessions: SseSession[] = [];
  const clients: McpClient[] = [];
  const releases: (() => void)[] = [];
  const accepted = inbox<RpcFrame>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (request.method === "GET") {
        const index = sessions.length;
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            const session: SseSession = {
              send(frame) {
                controller.enqueue(
                  encoder.encode(`event: message\ndata: ${JSON.stringify(frame)}\n\n`),
                );
              },
              end() {
                try {
                  controller.close();
                } catch {}
              },
            };
            sessions.push(session);
            opened.push(session);
            if (!options.omitEndpoint)
              controller.enqueue(encoder.encode(`event: endpoint\ndata: /messages/${index}\n\n`));
          },
        });
        return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
      }
      const frame: unknown = await request.json();
      if (!isRecord(frame)) return new Response("Invalid JSON-RPC", { status: 400 });
      received.push(frame);
      const session = sessions[Number(new URL(request.url).pathname.split("/").at(-1))];
      if (!session) return new Response("Missing session", { status: 404 });
      if (
        frame.id !== undefined &&
        !(options.blockInitialize && frame.method === "initialize") &&
        frame.method !== "tools/call"
      ) {
        session.send({
          jsonrpc: "2.0",
          id: frame.id,
          result:
            frame.method === "initialize" ? initializeResult : { tools: [{ name: "health" }] },
        });
      }
      if (options.blockPost && frame.method === "tools/call") {
        return new Promise<Response>((resolve) =>
          releases.push(() => resolve(new Response(null, { status: 202 }))),
        );
      }
      accepted.push(frame);
      return new Response(null, { status: 202 });
    },
  });
  cleanup.push(async () => {
    for (const client of clients) client.close();
    for (const session of sessions) session.end();
    for (const release of releases) release();
    await server.stop(true);
  });
  return {
    received,
    opened,
    accepted,
    async connect(timeout = 1000) {
      const client = await SseTransport.create("sse-timeout-fixture", {
        type: "sse",
        url: `http://127.0.0.1:${server.port}/events`,
        headers: manualHeaders,
        timeout,
      });
      clients.push(client);
      return client;
    },
  };
}

function startStdioFixture() {
  const received = inbox<{ server: string; params: unknown }>();
  cleanup.push(watchInboundNotice("fixture/received", (notice) => received.push(notice)));
  const spawning = spyOn(Bun, "spawn");
  const clients: McpClient[] = [];
  cleanup.push(() => {
    for (const client of clients) client.close();
  });
  return {
    received,
    spawning,
    async connect(options: { timeout?: number; blockInitialize?: boolean; name?: string } = {}) {
      const script = `
        let buffer = "";
        for await (const chunk of Bun.stdin.stream()) {
          buffer += new TextDecoder().decode(chunk);
          let newline;
          while ((newline = buffer.indexOf("\\n")) >= 0) {
            const frame = JSON.parse(buffer.slice(0, newline));
            buffer = buffer.slice(newline + 1);
            console.log(JSON.stringify({ jsonrpc: "2.0", method: "fixture/received", params: { method: frame.method, id: frame.id, requestId: frame.params?.requestId, pid: process.pid } }));
            if (frame.method === "tools/call" || (${options.blockInitialize === true} && frame.method === "initialize") || frame.id === undefined) continue;
            console.log(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: frame.method === "initialize" ? ${JSON.stringify(initializeResult)} : { tools: [{ name: "health" }] } }));
          }
        }
      `;
      const client = await StdioTransport.spawn(
        {
          type: "stdio",
          command: process.execPath,
          args: ["--no-env-file", "-e", script],
          timeout: options.timeout ?? 1000,
          env: { BASH_ENV: "", ENV: "" },
        },
        options.name ?? "stdio-timeout-fixture",
      );
      clients.push(client);
      return client;
    },
  };
}

async function nextMethod(
  source: { next(): Promise<RpcFrame> },
  method: string,
): Promise<RpcFrame> {
  while (true) {
    const frame = await source.next();
    if (frame.method === method) return frame;
  }
}

async function nextStdioMethod(
  source: ReturnType<typeof startStdioFixture>["received"],
  method: string,
): Promise<RpcFrame> {
  while (true) {
    const notice = await source.next();
    if (isRecord(notice.params) && notice.params.method === method) return notice.params;
  }
}

describe("HTTP configured deadlines", () => {
  test("bounds initialize and closes only the failed client", async () => {
    const healthy = await startHttpFixture().connect();
    const fixture = startHttpFixture({ blockInitialize: true });
    const connecting = fixture.connect();
    await nextMethod(fixture.received, "initialize");
    await expect(connecting).rejects.toThrow();
    expect((await healthy.listTools()).map((tool) => tool.name)).toEqual(["health"]);
    expect(healthy.isClosed()).toBe(false);
  });

  test.each([
    false,
    true,
  ])("holds a tool call's headers and streamed body to the server's timeout (stream=%s)", async (streamResponse) => {
    const fixture = startHttpFixture({ streamResponse });
    const client = await fixture.connect();
    jest.useFakeTimers();
    const call = client.callTool("blocked", {});
    await nextMethod(fixture.received, "tools/call");
    jest.advanceTimersByTime(1000);
    await expect(call).rejects.toThrow("timed out after 1s (total limit)");
    jest.useRealTimers();
    expect(client.isClosed()).toBe(false);
    expect((await client.listTools()).length).toBe(1);
  });

  test("close aborts pending requests and notifications without closing another client", async () => {
    const fixture = startHttpFixture();
    const client = await fixture.connect();
    const other = await fixture.connect();
    await client.listTools();
    const signal = new AbortController();
    const remove = spyOn(signal.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: signal.signal });
    await nextMethod(fixture.received, "tools/call");
    client.announce("fixture/blocked", {});
    await nextMethod(fixture.received, "fixture/blocked");
    client.close();
    client.close();
    await expect(call).rejects.toThrow("closed");
    await expect(client.listTools()).rejects.toThrow("closed");
    expect((await other.listTools()).length).toBe(1);
    const before = fixture.requests.length;
    client.announce("fixture/ignored", {});
    await other.listResources();
    expect(fixture.requests.length).toBe(before + 1);
    expect(other.isClosed()).toBe(false);
    // Native AbortSignal.any owns subscriptions; no turn listener is installed by this transport.
    expect(remove).not.toHaveBeenCalled();
  });

  test("an aborted tool call tells the server once to cancel it", async () => {
    const fixture = startHttpFixture();
    const client = await fixture.connect();
    const controller = new AbortController();
    const call = client.callTool("blocked", {}, { signal: controller.signal });
    const sent = await nextMethod(fixture.received, "tools/call");
    controller.abort();
    await expect(call).rejects.toThrow();
    const cancelled = await nextMethod(fixture.received, "notifications/cancelled");
    expect(cancelled.params).toMatchObject({ requestId: sent.id });
    expect((await client.listTools()).length).toBe(1);
    const notices = fixture.requests.filter((frame) => frame.method === "notifications/cancelled");
    expect(notices).toHaveLength(1);
    expect(client.isClosed()).toBe(false);
  });

  test("uses fallback and configured deadlines for requests and notifications", async () => {
    for (const timeout of [999, 5000]) {
      const fixture = startHttpFixture();
      const deadline = spyOn(AbortSignal, "timeout");
      const client = await fixture.connect(timeout);
      await client.listTools();
      client.announce("fixture/notice", {});
      await nextMethod(fixture.received, "fixture/notice");
      expect(deadline.mock.calls.every(([value]) => value === effectiveMcpTimeoutMs(timeout))).toBe(
        true,
      );
      expect(deadline.mock.calls.length).toBeGreaterThanOrEqual(4);
      deadline.mockRestore();
    }
  });
});

describe("SSE configured deadlines", () => {
  test("bounds endpoint discovery and aborts only its stream", async () => {
    const healthy = await startSseFixture().connect();
    const fixture = startSseFixture({ omitEndpoint: true });
    jest.useFakeTimers();
    const connecting = fixture.connect();
    await fixture.opened.next();
    jest.advanceTimersByTime(1000);
    await expect(connecting).rejects.toThrow("endpoint frame timeout");
    expect((await healthy.listTools()).length).toBe(1);
    expect(healthy.isClosed()).toBe(false);
  });

  test("bounds initialize and aborts its stream", async () => {
    const fixture = startSseFixture({ blockInitialize: true });
    jest.useFakeTimers();
    const connecting = fixture.connect();
    await nextMethod(fixture.received, "initialize");
    jest.advanceTimersByTime(1000);
    await expect(connecting).rejects.toThrow("timed out after 1s");
  });

  test.each([
    false,
    true,
  ])("bounds the entire POST and response wait (blocked POST=%s)", async (blockPost) => {
    const fixture = startSseFixture({ blockPost });
    const client = await fixture.connect();
    jest.useFakeTimers();
    const signal = new AbortController();
    const remove = spyOn(signal.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: signal.signal });
    await nextMethod(fixture.received, "tools/call");
    jest.advanceTimersByTime(999);
    expect(remove).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await expect(call).rejects.toThrow("timed out after 1s");
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await client.listTools()).length).toBe(1);
  });

  test("correlates replies arriving before the POST acknowledgement", async () => {
    const fixture = startSseFixture();
    const client = await fixture.connect();
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["health"]);
  });

  test("close rejects a blocked POST and aborts inbound handlers, preserving another stream", async () => {
    const fixture = startSseFixture({ blockPost: true });
    const client = await fixture.connect();
    const session = await fixture.opened.next();
    const other = await fixture.connect();
    await client.listTools();
    const inbound = Promise.withResolvers<AbortSignal>();
    const answer = Promise.withResolvers<unknown>();
    cleanup.push(
      registerInboundResponder("fixture/question", async ({ signal }) => {
        inbound.resolve(signal);
        return answer.promise;
      }),
    );
    session.send({ jsonrpc: "2.0", id: "question", method: "fixture/question" });
    const inboundSignal = await inbound.promise;
    const signal = new AbortController();
    const remove = spyOn(signal.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: signal.signal });
    await nextMethod(fixture.received, "tools/call");
    client.close();
    client.close();
    await expect(call).rejects.toThrow("closed");
    expect(remove).toHaveBeenCalledTimes(1);
    expect(inboundSignal.aborted).toBe(true);
    answer.resolve({ late: true });
    await expect(client.listTools()).rejects.toThrow("closed");
    expect((await other.listTools()).length).toBe(1);
    expect(other.isClosed()).toBe(false);
  });

  test("stream EOF rejects pending calls instead of waiting for their deadline", async () => {
    const fixture = startSseFixture();
    const client = await fixture.connect();
    const session = await fixture.opened.next();
    const call = client.callTool("blocked", {});
    await nextMethod(fixture.received, "tools/call");
    session.end();
    await expect(call).rejects.toThrow("stream ended");
    expect(client.isClosed()).toBe(true);
  });

  test("uses fallback and configured deadlines for POSTs, notices and inbound replies", async () => {
    for (const timeout of [999, 5000]) {
      const fixture = startSseFixture();
      const deadline = spyOn(AbortSignal, "timeout");
      const client = await fixture.connect(timeout);
      const session = await fixture.opened.next();
      await client.listTools();
      client.announce("fixture/notice", {});
      await nextMethod(fixture.received, "fixture/notice");
      session.send({ jsonrpc: "2.0", id: "unknown", method: "fixture/unknown" });
      while ((await fixture.received.next()).id !== "unknown") {}
      expect(deadline.mock.calls.every(([value]) => value === effectiveMcpTimeoutMs(timeout))).toBe(
        true,
      );
      expect(deadline.mock.calls.length).toBeGreaterThanOrEqual(5);
      deadline.mockRestore();
    }
  });
});

describe("stdio configured deadlines", () => {
  test("bounds initialize, kills only its child, and leaves a healthy child usable", async () => {
    const fixture = startStdioFixture();
    const healthy = await fixture.connect({ name: "healthy-stdio" });
    jest.useFakeTimers();
    const connecting = fixture.connect({ blockInitialize: true });
    await nextStdioMethod(fixture.received, "initialize");
    // The inbox also contains the healthy client's initialize; wait for the failed child.
    await nextStdioMethod(fixture.received, "initialize");
    jest.advanceTimersByTime(1000);
    await expect(connecting).rejects.toThrow("initialize` timed out after 1s");
    // The failed child's stop has begun, and it waits between looks on this clock.
    jest.useRealTimers();
    const spawned = fixture.spawning.mock.results.at(-1);
    if (spawned?.type !== "return") throw new Error("Expected the owned child process");
    await spawned.value.exited;
    expect(spawned.value.killed).toBe(true);
    expect((await healthy.listTools()).length).toBe(1);
    expect(healthy.isClosed()).toBe(false);
  });

  test.each([
    1000, 5000,
  ])("holds a tool call to the server's timeout and removes listeners (%s)", async (timeout) => {
    const fixture = startStdioFixture();
    const client = await fixture.connect({ timeout });
    jest.useFakeTimers();
    const signal = new AbortController();
    const remove = spyOn(signal.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: signal.signal });
    await nextStdioMethod(fixture.received, "tools/call");
    jest.advanceTimersByTime(timeout - 1);
    expect(remove).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    await expect(call).rejects.toThrow(`timed out after ${timeout / 1000}s (total limit)`);
    expect(remove).toHaveBeenCalledTimes(1);
    expect((await client.listTools()).length).toBe(1);
  });

  test("an aborted tool call tells the server once to cancel it and keeps the child usable", async () => {
    const fixture = startStdioFixture();
    const client = await fixture.connect();
    const controller = new AbortController();
    const call = client.callTool("blocked", {}, { signal: controller.signal });
    const sent = await nextStdioMethod(fixture.received, "tools/call");
    controller.abort();
    await expect(call).rejects.toBeInstanceOf(AbortError);
    const cancelled = await nextStdioMethod(fixture.received, "notifications/cancelled");
    expect(cancelled.requestId).toBe(sent.id);
    // Frames reach the child in order: a second notice would precede this listing.
    expect((await client.listTools()).length).toBe(1);
    let next = await fixture.received.next();
    while (isRecord(next.params) && next.params.method !== "tools/list") {
      expect(next.params.method).not.toBe("notifications/cancelled");
      next = await fixture.received.next();
    }
    expect(client.isClosed()).toBe(false);
  });

  test("close rejects calls, drops cached tools, and terminates only its child", async () => {
    const fixture = startStdioFixture();
    const client = await fixture.connect();
    const spawned = fixture.spawning.mock.results.at(-1);
    if (spawned?.type !== "return") throw new Error("Expected the owned child process");
    const other = await fixture.connect({ name: "other-stdio" });
    await client.listTools();
    const signal = new AbortController();
    const remove = spyOn(signal.signal, "removeEventListener");
    const call = client.callTool("blocked", {}, { signal: signal.signal });
    await nextStdioMethod(fixture.received, "tools/call");
    client.close();
    client.close();
    await expect(call).rejects.toThrow("closed");
    expect(remove).toHaveBeenCalledTimes(1);
    await spawned.value.exited;
    expect(spawned.value.killed).toBe(true);
    await expect(client.listTools()).rejects.toThrow("closed");
    expect((await other.listTools()).length).toBe(1);
    expect(other.isClosed()).toBe(false);
  });
});
