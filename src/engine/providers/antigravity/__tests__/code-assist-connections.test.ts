import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn } from "bun:test";
import * as tls from "node:tls";
import * as auth from "@/engine/providers/antigravity/auth.ts";
import * as fingerprint from "@/engine/providers/antigravity/fingerprint.ts";
import { callCodeAssist } from "@/engine/providers/antigravity/rpc.ts";
import { antigravityStream } from "@/engine/providers/antigravity/stream.ts";
import {
  FIXTURE_TLS,
  isolateTransportFixtures,
} from "@/engine/transport/__tests__/http1-fixture.ts";
import * as configModule from "@/kernel/config/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

isolateTransportFixtures();

const STREAM_PATH = "/v1internal:streamGenerateContent?alt=sse";
const QUOTA_PATH = "/v1internal:retrieveUserQuotaSummary";
const LOAD_PATH = "/v1internal:loadCodeAssist";
const SSE_EVENT = 'data: {"response":{}}\n\n';

interface Served {
  /** Which server-side connection carried the request, numbered from 1. */
  connection: number;
  path: string;
}

/** A keep-alive Cloud Code double: a chunked SSE body for the stream, a sized JSON body otherwise. */
async function startService(hold: (path: string) => Promise<void> = async () => {}) {
  const served: Served[] = [];
  const sockets = new Set<tls.TLSSocket>();
  let connections = 0;
  const server = tls.createServer({ ...FIXTURE_TLS, ALPNProtocols: ["http/1.1"] }, (socket) => {
    const connection = ++connections;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let pending = Buffer.alloc(0);
    socket.on("data", async (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      while (true) {
        const end = pending.indexOf("\r\n\r\n");
        if (end < 0) return;
        const head = pending.subarray(0, end).toString("latin1");
        const chunked = /\r\nTransfer-Encoding: chunked/i.test(head);
        const bodyEnd = chunked
          ? pending.indexOf("\r\n0\r\n\r\n", end) + 7
          : end + 4 + Number(/\r\nContent-Length: (\d+)/i.exec(head)?.[1] ?? 0);
        if ((chunked && bodyEnd < 7) || pending.length < bodyEnd) return;
        pending = pending.subarray(bodyEnd);
        const path = head.split(" ")[1] ?? "";
        served.push({ connection, path });
        await hold(path);
        socket.write(
          path === STREAM_PATH
            ? `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(SSE_EVENT).toString(16)}\r\n${SSE_EVENT}\r\n0\r\n\r\n`
            : "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}",
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("service has no TCP port");
  return {
    origin: `https://localhost:${address.port}`,
    served,
    connections: () => connections,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

function context(sessionId: string): RequestContext {
  return {
    provider: "antigravity",
    model: "gemini-4-carbon",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: "/fixture",
  } as unknown as RequestContext;
}

describe("Cloud Code connections", () => {
  let service: Awaited<ReturnType<typeof startService>>;
  let spies: Mock<(...args: never[]) => unknown>[] = [];

  const useService = async (hold?: (path: string) => Promise<void>): Promise<void> => {
    service = await startService(hold);
    spies.push(
      spyOn(fingerprint, "streamGenerateContentUrl").mockReturnValue(
        `${service.origin}${STREAM_PATH}`,
      ) as Mock<(...args: never[]) => unknown>,
    );
  };

  const stream = async (sessionId: string): Promise<void> => {
    const chunks = await Array.fromAsync(
      antigravityStream(context(sessionId), { contents: [] }, new AbortController().signal),
    );
    expect(Buffer.concat(chunks).toString()).toBe(SSE_EVENT);
  };

  const rpc = (path: string, accessToken = "fixture-token") =>
    callCodeAssist({ url: `${service.origin}${path}`, accessToken, body: { project: "p" } });

  beforeEach(() => {
    spies = [
      spyOn(auth, "currentTokens").mockResolvedValue({
        accessToken: "fixture-token",
        refreshToken: "fixture-refresh",
        expiresAt: Date.now() + 3_600_000,
        scopes: [],
      }),
      spyOn(auth, "resolveProjectId").mockResolvedValue("fixture-project"),
      spyOn(auth, "authorizationHeader").mockResolvedValue("Bearer fixture-token"),
      spyOn(configModule, "loadConfig").mockResolvedValue({} as never),
    ] as Mock<(...args: never[]) => unknown>[];
  });

  afterEach(async () => {
    for (const spy of spies) spy.mockRestore();
    await service?.close();
  });

  it("a quota read after a turn's stream goes out on the stream's connection", async () => {
    await useService();
    await stream("session-one");
    expect((await rpc(QUOTA_PATH)).ok).toBe(true);
    await stream("session-one");

    expect(service.served).toEqual([
      { connection: 1, path: STREAM_PATH },
      { connection: 1, path: QUOTA_PATH },
      { connection: 1, path: STREAM_PATH },
    ]);
  });

  it("sequential calls share one connection whichever session or call sends them", async () => {
    await useService();
    await rpc(LOAD_PATH);
    await rpc(QUOTA_PATH);
    await stream("session-one");
    await stream("session-two");
    await rpc(LOAD_PATH);

    expect(service.connections()).toBe(1);
    expect(service.served.map((entry) => entry.path)).toEqual([
      LOAD_PATH,
      QUOTA_PATH,
      STREAM_PATH,
      STREAM_PATH,
      LOAD_PATH,
    ]);
  });

  it("calls in flight together open their own connections, and the last one returned is reused first", async () => {
    let releaseQuota = (): void => {};
    const quotaHeld = new Promise<void>((resolve) => {
      releaseQuota = resolve;
    });
    await useService((path) => (path === QUOTA_PATH ? quotaHeld : Promise.resolve()));
    const quota = rpc(QUOTA_PATH);
    while (service.served.length === 0) await Bun.sleep(5);
    await stream("session-one");
    releaseQuota();
    await quota;
    await rpc(LOAD_PATH);

    expect(service.served).toEqual([
      { connection: 1, path: QUOTA_PATH },
      { connection: 2, path: STREAM_PATH },
      { connection: 1, path: LOAD_PATH },
    ]);
  });

  it("never shares a connection between two sign-ins", async () => {
    await useService();
    await stream("session-one");
    await rpc(QUOTA_PATH, "other-sign-in-token");
    await rpc(QUOTA_PATH);

    expect(service.served).toEqual([
      { connection: 1, path: STREAM_PATH },
      { connection: 2, path: QUOTA_PATH },
      { connection: 1, path: QUOTA_PATH },
    ]);
  });

  it("a retry on a fresh connection retires the connections the calls shared", async () => {
    await useService();
    await rpc(QUOTA_PATH);
    const chunks = await Array.fromAsync(
      antigravityStream(
        { ...context("session-one"), freshConnection: true } as RequestContext,
        { contents: [] },
        new AbortController().signal,
      ),
    );
    expect(Buffer.concat(chunks).toString()).toBe(SSE_EVENT);
    await rpc(LOAD_PATH);

    expect(service.served).toEqual([
      { connection: 1, path: QUOTA_PATH },
      { connection: 2, path: STREAM_PATH },
      { connection: 3, path: LOAD_PATH },
    ]);
  });
});
