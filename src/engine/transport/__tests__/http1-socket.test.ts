import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { createServer, type Server, type Socket } from "node:net";
import { collectErrorBody, dechunk, sendSizedRequest } from "@/engine/transport/http1-socket.ts";
import { useFixtureRelay } from "./http1-fixture.ts";

async function* chunks(...parts: string[]): AsyncGenerator<Buffer> {
  for (const part of parts) yield Buffer.from(part, "latin1");
}

async function collect(src: AsyncIterable<Buffer>): Promise<string> {
  let out = "";
  for (const buf of await Array.fromAsync(src)) out += buf.toString("latin1");
  return out;
}

describe("dechunk", () => {
  test("decodes a well-formed chunked body", async () => {
    const body = await collect(dechunk(chunks("5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n")));
    expect(body).toBe("hello world");
  });

  test("handles a size line split across network chunks", async () => {
    const body = await collect(dechunk(chunks("5\r", "\nhello\r\n", "0\r\n\r\n")));
    expect(body).toBe("hello");
  });

  test("fails fast on a malformed size line instead of spinning", async () => {
    const malformed = dechunk(chunks('{"not":"chunked"}\r\nrest\r\n'));
    await expect(collect(malformed)).rejects.toThrow(/malformed chunk size line/);
  });

  test.each([
    "2junk",
    "0x2",
    "-1",
    "+2",
    " 2",
    "",
    "20000000000000",
  ])("rejects invalid or imprecise size token %j", async (size) => {
    await expect(collect(dechunk(chunks(`${size}\r\nok\r\n0\r\n\r\n`)))).rejects.toMatchObject({
      code: "ECONNRESET",
    });
  });

  test.each([
    "",
    "2",
    "2\r",
    "2\r\no",
    "2\r\nok",
    "2\r\nok\r",
    "2\r\nok\r\n",
    "2\r\nok\r\n0\r\n",
    "0\r\nX-Trailer: pending\r\n",
    "0\r\n\r",
  ])("rejects incomplete body at EOF %j", async (body) => {
    await expect(collect(dechunk(chunks(body)))).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test("rejects bytes in place of a data CRLF", async () => {
    await expect(collect(dechunk(chunks("2\r\nokXX0\r\n\r\n")))).rejects.toThrow("missing CRLF");
  });

  test("accepts extensions, leading zeroes, uppercase hex and fragmented trailers", async () => {
    const body =
      '000A;name="value;quoted";flag\r\n0123456789\r\n0;end=yes\r\nX-One: first\r\nX-Two: second\r\n\r\n';
    expect(await collect(dechunk(chunks(...body)))).toBe("0123456789");
  });

  test("does not finish before the trailer section terminates", async () => {
    let finishTrailers = () => {};
    const ready = new Promise<void>((resolve) => {
      finishTrailers = resolve;
    });
    async function* source(): AsyncGenerator<Buffer> {
      yield Buffer.from("2\r\nok\r\n0\r\nX-Trailer: value\r\n");
      await ready;
      yield Buffer.from("\r\n");
    }
    const decoded = dechunk(source());
    expect((await decoded.next()).value?.toString()).toBe("ok");
    let completed = false;
    const ending = decoded.next().then((result) => {
      completed = true;
      return result;
    });
    await Promise.resolve();
    expect(completed).toBe(false);
    finishTrailers();
    expect((await ending).done).toBe(true);
  });
});

describe("collectErrorBody", () => {
  test("caps a single oversized chunk at 65536 bytes and closes its iterator", async () => {
    let closed = false;
    async function* source(): AsyncGenerator<Buffer> {
      try {
        yield Buffer.alloc(100 * 1024, 120);
      } finally {
        closed = true;
      }
    }
    expect(await collectErrorBody(source())).toBe("x".repeat(65536));
    expect(closed).toBe(true);
  });

  test("applies the remaining budget across several chunks", async () => {
    const body = await collectErrorBody(chunks("a".repeat(65530), "b".repeat(100)));
    expect(body).toBe(`${"a".repeat(65530)}bbbbbb`);
  });

  test("clears the deadline when next rejects and runs iterator cleanup", async () => {
    const clear = spyOn(globalThis, "clearTimeout");
    let closed = false;
    async function* source(): AsyncGenerator<Buffer> {
      try {
        yield await Promise.reject<Buffer>(new Error("fixture read failed"));
      } finally {
        closed = true;
      }
    }
    try {
      await expect(collectErrorBody(source())).rejects.toThrow("fixture read failed");
      expect(closed).toBe(true);
      expect(clear).toHaveBeenCalledTimes(1);
    } finally {
      clear.mockRestore();
    }
  });
});

/** A local proxy that never completes a request, so only an abort can end one. */
interface StalledProxy {
  port: number;
  connections(): number;
  received(): string;
  closed: Promise<void>;
  stop(): Promise<void>;
}

async function startStalledProxy(answerConnect: boolean): Promise<StalledProxy> {
  let data = Buffer.alloc(0);
  const sockets: Socket[] = [];
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server: Server = createServer((socket: Socket) => {
    sockets.push(socket);
    socket.on("data", (chunk: Buffer) => {
      const first = data.length === 0;
      data = Buffer.concat([data, chunk]);
      if (answerConnect && first) socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    });
    socket.on("close", markClosed);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    port: typeof address === "object" && address ? address.port : 0,
    connections: () => sockets.length,
    received: () => data.toString("latin1"),
    closed,
    stop: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_000;
  while (!condition() && Date.now() < deadline) await Bun.sleep(5);
  expect(condition()).toBe(true);
}

function request(signal: AbortSignal): Promise<unknown> {
  return sendSizedRequest(
    {
      url: new URL("https://image-host.invalid/v1internal:generateContent"),
      headerLines: ["Content-Type: application/json"],
      payload: Buffer.from('{"prompt":"x"}', "utf8"),
      abortSignal: signal,
    },
    0,
  );
}

describe("sized request cancellation", () => {
  useFixtureRelay();
  const proxyKeys = ["HTTPS_PROXY", "https_proxy"] as const;
  let savedProxy: Record<string, string | undefined>;
  beforeEach(() => {
    savedProxy = Object.fromEntries(proxyKeys.map((key) => [key, process.env[key]]));
  });
  const connectLine =
    "CONNECT image-host.invalid:443 HTTP/1.1\r\nHost: image-host.invalid:443\r\nUser-Agent: Go-http-client/1.1\r\n\r\n";
  let proxy: StalledProxy | undefined;

  async function useProxy(answerConnect: boolean): Promise<StalledProxy> {
    proxy = await startStalledProxy(answerConnect);
    process.env.HTTPS_PROXY = `http://127.0.0.1:${proxy.port}`;
    return proxy;
  }

  afterEach(async () => {
    for (const key of proxyKeys) {
      const value = savedProxy[key];
      if (value === undefined) {
        // Writing first invalidates cached case aliases on Windows.
        process.env[key] = "";
        delete process.env[key];
      } else process.env[key] = value;
    }
    await proxy?.stop();
    proxy = undefined;
  });

  test("an already-cancelled request opens no connection", async () => {
    const stalled = await useProxy(false);
    const controller = new AbortController();
    controller.abort();

    await expect(request(controller.signal)).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(stalled.connections()).toBe(0);
  }, 2_000);

  test("cancelling while the proxy tunnel opens closes it before any request", async () => {
    const stalled = await useProxy(false);
    const controller = new AbortController();
    const pending = request(controller.signal);
    await until(() => stalled.received().startsWith("CONNECT "));

    controller.abort();

    await expect(pending).rejects.toThrow();
    await stalled.closed;
    expect(stalled.received()).toBe(connectLine);
  }, 2_000);

  test("cancelling during the TLS handshake closes the socket before any request", async () => {
    const stalled = await useProxy(true);
    const controller = new AbortController();
    const pending = request(controller.signal);
    await until(() => stalled.received().length > connectLine.length);

    controller.abort();

    await expect(pending).rejects.toThrow();
    await stalled.closed;
    expect(stalled.received()).not.toContain("POST ");
  }, 2_000);
});
