/**
 * A fictional MCP server over HTTP on the loopback interface, driven from the
 * test that started it.
 *
 * It answers JSON-RPC posts, hands out a session on `initialize`, and offers a
 * stream of its own messages on GET unless told not to. The test can push
 * frames down that stream, end it, put the server out of service, make its tool
 * listing fail, or have the next reply to a method arrive as an event stream
 * with other frames ahead of it. Told to, it answers every request that lacks
 * its bearer token with 401 and a challenge naming its resource metadata.
 */

import { PROTOCOL_VERSION } from "@/kernel/mcp/protocol/constants.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

export type RpcFrame = Record<string, unknown>;

export interface LoopbackServerOptions {
  tools?: string[];
  /** What a tool declares beyond its name and description, by tool name. */
  toolDeclarations?: Record<string, RpcFrame>;
  capabilities?: Record<string, unknown>;
  /** Whether it offers a listening stream on GET. */
  listens?: boolean;
  /** Requests without this bearer token are refused with a challenge naming the metadata. */
  signIn?: { token: string; resourceMetadataUrl: string };
}

export interface ListeningRequest {
  session: string | null;
  lastEventId: string | null;
}

export interface LoopbackMcpServer {
  url: string;
  /** Every JSON-RPC frame posted to it, in arrival order. */
  received: RpcFrame[];
  /** Every request for its listening stream, in arrival order. */
  listeningRequests: ListeningRequest[];
  /** How many requests it refused for lacking its bearer token. */
  refusals(): number;
  setTools(names: string[]): void;
  /** Sends a frame down every open listening stream, under the next event id. */
  push(frame: object): void;
  /** Ends every open listening stream, as a restarting server does. */
  endStreams(): void;
  /** Ends its streams and answers everything with 503 until `recover`. */
  goDown(): void;
  recover(): void;
  /** `tools/list` answers with this HTTP status until set back to null. */
  failListing(status: number | null): void;
  /** The next reply to `method` goes out as an event stream, these frames ahead of it. */
  interleaveBefore(method: string, frames: object[]): void;
  /** Forgets every session it handed out: a request carrying one gets 404. */
  forgetSessions(): void;
  openStreams(): number;
  count(method: string): number;
  stop(): Promise<void>;
}

const encoder = new TextEncoder();

function eventBytes(frame: object, id?: string): Uint8Array {
  const idLine = id === undefined ? "" : `id: ${id}\n`;
  return encoder.encode(`event: message\n${idLine}data: ${JSON.stringify(frame)}\n\n`);
}

function toolEntry(name: string, declared: RpcFrame = {}): RpcFrame {
  return {
    name,
    description: `Reads the fictional harbor's ${name.replaceAll("_", " ")}.`,
    inputSchema: { type: "object", properties: {} },
    ...declared,
  };
}

export function startLoopbackMcpServer(options: LoopbackServerOptions = {}): LoopbackMcpServer {
  let tools = options.tools ?? ["beacon_status"];
  const capabilities = options.capabilities ?? { tools: { listChanged: true } };
  const listens = options.listens ?? true;
  const received: RpcFrame[] = [];
  const listeningRequests: ListeningRequest[] = [];
  const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const sessions = new Set<string>();
  const interleaved = new Map<string, object[]>();
  let down = false;
  let listingFailure: number | null = null;
  let nextSession = 1;
  let nextEvent = 1;

  function endStreams(): void {
    for (const stream of streams) {
      try {
        stream.close();
      } catch {}
    }
    streams.clear();
  }

  function sessionRefused(request: Request): boolean {
    const session = request.headers.get("Mcp-Session-Id");
    return session !== null && !sessions.has(session);
  }

  function openListeningStream(request: Request): Response {
    listeningRequests.push({
      session: request.headers.get("Mcp-Session-Id"),
      lastEventId: request.headers.get("Last-Event-ID"),
    });
    if (!listens) return new Response(null, { status: 405 });
    if (sessionRefused(request)) return new Response(null, { status: 404 });
    let opened: ReadableStreamDefaultController<Uint8Array> | null = null;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        opened = controller;
        streams.add(controller);
        controller.enqueue(encoder.encode(": listening\n\n"));
      },
      cancel() {
        if (opened !== null) streams.delete(opened);
      },
    });
    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  }

  function result(frame: RpcFrame): unknown {
    if (frame.method === "initialize") {
      return {
        protocolVersion: PROTOCOL_VERSION,
        serverInfo: { name: "fictional-harbor", version: "1.0.0" },
        capabilities,
      };
    }
    if (frame.method === "tools/list")
      return { tools: tools.map((name) => toolEntry(name, options.toolDeclarations?.[name])) };
    if (frame.method === "tools/call") {
      return { content: [{ type: "text", text: "The fictional beacon is lit." }] };
    }
    if (frame.method === "prompts/list") return { prompts: [] };
    return undefined;
  }

  function reply(frame: RpcFrame, headers: Record<string, string>): Response {
    const answer = result(frame);
    const message =
      answer === undefined
        ? { jsonrpc: "2.0", id: frame.id, error: { code: -32601, message: "Method not found" } }
        : { jsonrpc: "2.0", id: frame.id, result: answer };
    const ahead = typeof frame.method === "string" ? interleaved.get(frame.method) : undefined;
    if (ahead === undefined) return Response.json(message, { headers });
    interleaved.delete(String(frame.method));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const other of ahead) controller.enqueue(eventBytes(other));
        controller.enqueue(eventBytes(message));
        controller.close();
      },
    });
    return new Response(body, { headers: { ...headers, "Content-Type": "text/event-stream" } });
  }

  async function answerPost(request: Request): Promise<Response> {
    const frame: unknown = await request.json();
    if (!isRecord(frame)) return new Response("Invalid JSON-RPC", { status: 400 });
    received.push(frame);
    if (down) return new Response("Out of service", { status: 503 });
    if (frame.method !== "initialize" && sessionRefused(request)) {
      return new Response("Unknown session", { status: 404 });
    }
    if (frame.id === undefined || frame.method === undefined) {
      return new Response(null, { status: 202 });
    }
    if (frame.method === "tools/list" && listingFailure !== null) {
      return new Response("Listing refused", { status: listingFailure });
    }
    if (frame.method === "initialize") {
      const session = `fictional-session-${nextSession++}`;
      sessions.add(session);
      return reply(frame, { "Mcp-Session-Id": session });
    }
    return reply(frame, {});
  }

  let refused = 0;

  function unauthorized(request: Request): Response | null {
    const signIn = options.signIn;
    if (!signIn || request.headers.get("Authorization") === `Bearer ${signIn.token}`) return null;
    refused += 1;
    return new Response("Sign-in required", {
      status: 401,
      headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${signIn.resourceMetadataUrl}"`,
      },
    });
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const refused = unauthorized(request);
      if (refused) return refused;
      if (request.method === "GET") {
        if (down) return new Response("Out of service", { status: 503 });
        return openListeningStream(request);
      }
      return answerPost(request);
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    received,
    listeningRequests,
    refusals: () => refused,
    setTools(names) {
      tools = names;
    },
    push(frame) {
      const bytes = eventBytes(frame, `fictional-event-${nextEvent++}`);
      for (const stream of streams) stream.enqueue(bytes);
    },
    endStreams,
    goDown() {
      down = true;
      endStreams();
    },
    recover() {
      down = false;
    },
    failListing(status) {
      listingFailure = status;
    },
    interleaveBefore(method, frames) {
      interleaved.set(method, frames);
    },
    forgetSessions() {
      sessions.clear();
    },
    openStreams: () => streams.size,
    count: (method) => received.filter((frame) => frame.method === method).length,
    async stop() {
      endStreams();
      await server.stop(true);
    },
  };
}
