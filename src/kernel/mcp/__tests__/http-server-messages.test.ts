import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  PROMPTS_CHANGED_NOTICE,
  RESOURCES_CHANGED_NOTICE,
  TOOLS_CHANGED_NOTICE,
} from "@/kernel/mcp/protocol/constants.ts";
import { registerInboundResponder, watchInboundNotice } from "@/kernel/mcp/protocol/inbound.ts";
import { setReconnectClockForTests } from "@/kernel/mcp/runtime/reconnect.ts";
import { HttpTransport } from "@/kernel/mcp/transport/http.ts";
import {
  type LoopbackMcpServer,
  type LoopbackServerOptions,
  startLoopbackMcpServer,
} from "./loopback-server.fixture.ts";
import { type SteppedClock, steppedClock, until } from "./stepped-clock.fixture.ts";

const cleanup: (() => void | Promise<void>)[] = [];
let clock: SteppedClock;

beforeEach(() => {
  clock = steppedClock();
  setReconnectClockForTests(clock.clock);
});

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  setReconnectClockForTests(null);
});

function harbor(options: LoopbackServerOptions = {}): LoopbackMcpServer {
  const server = startLoopbackMcpServer(options);
  cleanup.push(() => server.stop());
  return server;
}

interface Connection {
  client: HttpTransport;
  closings: () => number;
}

async function connect(server: LoopbackMcpServer): Promise<Connection> {
  let closings = 0;
  const client = await HttpTransport.create(
    "harbor",
    { type: "http", url: server.url, headers: { Authorization: "Bearer fictional-token" } },
    { onClosed: () => (closings += 1) },
  );
  cleanup.push(() => client.close());
  return { client, closings: () => closings };
}

function noticesOf(method: string): string[] {
  const servers: string[] = [];
  cleanup.push(watchInboundNotice(method, (notice) => servers.push(notice.server)));
  return servers;
}

describe("messages an HTTP server sends unasked", () => {
  test("a question asked ahead of a reply is answered on the same endpoint", async () => {
    cleanup.push(registerInboundResponder("fictional/depth", async () => ({ fathoms: 12 })));
    const server = harbor();
    const { client } = await connect(server);
    server.interleaveBefore("tools/list", [
      { jsonrpc: "2.0", id: "harbor-question-1", method: "fictional/depth", params: {} },
    ]);

    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["beacon_status"]);

    await until(
      () => server.received.some((frame) => frame.id === "harbor-question-1"),
      "the answer to arrive",
    );
    expect(server.received.find((frame) => frame.id === "harbor-question-1")).toEqual({
      jsonrpc: "2.0",
      id: "harbor-question-1",
      result: { fathoms: 12 },
    });
  });

  test("a tool list change on the listening stream is delivered and the tools listed anew", async () => {
    const changes = noticesOf(TOOLS_CHANGED_NOTICE);
    const server = harbor();
    const { client } = await connect(server);
    await client.listTools();
    await until(() => server.openStreams() === 1, "the listening stream to open");

    server.setTools(["beacon_status", "tide_table"]);
    server.push({ jsonrpc: "2.0", method: TOOLS_CHANGED_NOTICE });
    await until(() => changes.length === 1, "the change to be delivered");

    expect(changes).toEqual(["harbor"]);
    expect((await client.listTools()).map((tool) => tool.name)).toEqual([
      "beacon_status",
      "tide_table",
    ]);
  });

  test("a change to a list the server never offered is not delivered", async () => {
    const promptChanges = noticesOf(PROMPTS_CHANGED_NOTICE);
    const resourceChanges = noticesOf(RESOURCES_CHANGED_NOTICE);
    const toolChanges = noticesOf(TOOLS_CHANGED_NOTICE);
    const server = harbor({ capabilities: { tools: { listChanged: true } } });
    await connect(server);
    await until(() => server.openStreams() === 1, "the listening stream to open");

    server.push({ jsonrpc: "2.0", method: PROMPTS_CHANGED_NOTICE });
    server.push({ jsonrpc: "2.0", method: RESOURCES_CHANGED_NOTICE });
    server.push({ jsonrpc: "2.0", method: TOOLS_CHANGED_NOTICE });
    await until(() => toolChanges.length === 1, "the declared change to be delivered");

    expect(promptChanges).toEqual([]);
    expect(resourceChanges).toEqual([]);
  });

  test("a reopened listening stream resumes after the last event it carried, in the same session", async () => {
    const server = harbor();
    await connect(server);
    await until(() => server.openStreams() === 1, "the listening stream to open");
    server.push({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } });
    await Bun.sleep(10);

    server.endStreams();
    expect(await clock.passNext()).toBe(1_000);
    await until(() => server.listeningRequests.length === 2, "the stream to be asked for again");

    const [first, reopened] = server.listeningRequests;
    expect(first?.lastEventId).toBeNull();
    expect(reopened?.lastEventId).toBe("fictional-event-1");
    expect(reopened?.session).toBe(first?.session ?? "missing");
  });

  test("a server that offers no listening stream is still used for requests", async () => {
    const server = harbor({ listens: false });
    const { client, closings } = await connect(server);

    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["beacon_status"]);
    await Bun.sleep(10);

    expect(server.listeningRequests).toHaveLength(1);
    expect(client.isClosed()).toBe(false);
    expect(closings()).toBe(0);
    expect(clock.requested).toEqual([]);
  });
});

describe("an HTTP connection that is lost", () => {
  test("ends once its listening stream cannot be reopened", async () => {
    const server = harbor();
    const { client, closings } = await connect(server);
    await until(() => server.openStreams() === 1, "the listening stream to open");

    server.goDown();
    await clock.passUntil(2);
    await until(() => client.isClosed(), "the connection to end");

    expect(closings()).toBe(1);
    expect(clock.requested).toEqual([1_000, 1_500]);
  });

  test("ends when the server no longer knows its session", async () => {
    const server = harbor({ listens: false });
    const { client, closings } = await connect(server);

    server.forgetSessions();

    await expect(client.callTool("beacon_status", {})).rejects.toThrow("HTTP 404");
    expect(client.isClosed()).toBe(true);
    expect(closings()).toBe(1);
  });

  test("ends after requests fail in passing three times in a row", async () => {
    const server = harbor({ listens: false });
    const { client } = await connect(server);
    server.goDown();

    for (const attempt of [1, 2]) {
      await expect(client.callTool("beacon_status", { attempt })).rejects.toThrow("HTTP 503");
      expect(client.isClosed()).toBe(false);
    }
    await expect(client.callTool("beacon_status", { attempt: 3 })).rejects.toThrow("HTTP 503");

    expect(client.isClosed()).toBe(true);
  });
});
