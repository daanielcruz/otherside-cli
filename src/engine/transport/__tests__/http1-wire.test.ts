import { describe, expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { buildInferenceHeaders, userAgent } from "@/engine/providers/antigravity/fingerprint.ts";
import { callCodeAssist } from "@/engine/providers/antigravity/rpc.ts";
import { translateResponseAntigravity } from "@/engine/providers/antigravity/translate.ts";
import {
  collectErrorBody,
  collectText,
  sendChunkedRequest,
  sendSizedRequest,
} from "@/engine/transport/http1-socket.ts";
import { parseSse } from "@/kernel/std/stream/sse.ts";
import {
  byteParts,
  chunkedBody,
  isolateTransportFixtures,
  requestInput,
  sendFragments,
  startHttpFixture,
} from "./http1-fixture.ts";

isolateTransportFixtures();

async function sizedText(): Promise<string> {
  const response = await sendSizedRequest(requestInput(), 1);
  return collectText(response.body);
}

const FINISHED_EVENT =
  'data: {"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}\n\n';

describe("HTTP request wire", () => {
  test("preserves default authority, ordered duplicate headers, query and UTF-8 byte length", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}");
    });
    const payload = Buffer.from('{"prompt":"ação 漢字"}');
    const response = await sendSizedRequest(
      requestInput({
        payload,
        headerLines: ["User-Agent: fixture", "X-Repeat: one", "X-Repeat: two"],
      }),
      1,
    );
    expect(await collectText(response.body)).toBe("{}");
    expect(fixture.received()).toEqual(
      Buffer.concat([
        Buffer.from(
          `POST /rpc?q=a%20b HTTP/1.1\r\nHost: localhost\r\nUser-Agent: fixture\r\nContent-Length: ${payload.length}\r\nX-Repeat: one\r\nX-Repeat: two\r\n\r\n`,
        ),
        payload,
      ]),
    );
    expect(fixture.connectHead()).toBe(
      "CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\nUser-Agent: Go-http-client/1.1\r\n\r\n",
    );
    expect(fixture.alpn()).toBe("http/1.1");
    await fixture.closed;
    expect(fixture.isClosed()).toBe(true);
  });

  test("sends explicit HTTPS port in CONNECT and Host", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    const response = await sendSizedRequest(
      requestInput({ url: new URL(`https://localhost:${fixture.port}/rpc`) }),
      1,
    );
    expect(await collectText(response.body)).toBe("ok");
    expect(fixture.connectHead()).toBe(
      `CONNECT localhost:${fixture.port} HTTP/1.1\r\nHost: localhost:${fixture.port}\r\nUser-Agent: Go-http-client/1.1\r\n\r\n`,
    );
    expect(fixture.received().toString()).toContain(`\r\nHost: localhost:${fixture.port}\r\n`);
  });

  test.each(["", ":8443"])("retains IPv6 authority brackets with port %j", async (port) => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    const response = await sendSizedRequest(
      requestInput({ url: new URL(`https://[::1]${port}/rpc`) }),
      1,
    );
    expect(await collectText(response.body)).toBe("ok");
    expect(fixture.connectHead()).toBe(
      `CONNECT [::1]:${port ? "8443" : "443"} HTTP/1.1\r\nHost: [::1]:${port ? "8443" : "443"}\r\nUser-Agent: Go-http-client/1.1\r\n\r\n`,
    );
    expect(fixture.received().toString()).toContain(`\r\nHost: [::1]${port}\r\n`);
  });

  test("connects directly to an ephemeral HTTPS port", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    delete process.env.HTTPS_PROXY;
    const response = await sendSizedRequest(
      requestInput({ url: new URL(`https://127.0.0.1:${fixture.port}/rpc`) }),
      1,
    );
    expect(await collectText(response.body)).toBe("ok");
    expect(fixture.connectHead()).toBe("");
    expect(fixture.received().toString()).toContain(`\r\nHost: 127.0.0.1:${fixture.port}\r\n`);
  });

  test.each(["http:", "ftp:", "wss:"])("rejects %s before trying to connect", async (protocol) => {
    // Parsing this invalid proxy would fail if protocol validation ran too late.
    process.env.HTTPS_PROXY = "not a URL";
    await expect(
      sendSizedRequest(requestInput({ url: new URL(`${protocol}//localhost/`) }), 1),
    ).rejects.toThrow("requires HTTPS");
    await expect(
      sendChunkedRequest(requestInput({ url: new URL(`${protocol}//localhost/`) })),
    ).rejects.toThrow("requires HTTPS");
  });

  test.each([
    "not-covered.invalid",
    "127.0.0.2",
    "[::2]",
  ])("keeps TLS identity verification enabled for %s through CONNECT", async (host) => {
    await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
    });
    await expect(
      sendSizedRequest(requestInput({ url: new URL(`https://${host}/`) }), 1),
    ).rejects.toThrow();
  });

  test("chunked requests size the UTF-8 buffer and emit the terminal frame", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
    });
    const payload = Buffer.from("ação 漢字");
    const response = await sendChunkedRequest(
      requestInput({ payload, headerLines: ["Transfer-Encoding: chunked"] }),
    );
    expect(await collectText(response.body)).toBe("ok");
    expect(fixture.received()).toEqual(
      Buffer.concat([
        Buffer.from(
          `POST /rpc?q=a%20b HTTP/1.1\r\nHost: localhost\r\nTransfer-Encoding: chunked\r\n\r\n${payload.length.toString(16)}\r\n`,
        ),
        payload,
        Buffer.from("\r\n0\r\n\r\n"),
      ]),
    );
  });
});

describe("HTTP response framing", () => {
  test("reads fragmented status, header delimiter and UTF-8 body", async () => {
    await startHttpFixture(async (socket) => {
      const bytes = Buffer.from("ação");
      await sendFragments(socket, [
        "HT",
        "TP/1.1 200 O",
        "K\r\nX-Test: yes\r",
        "\nContent-Length: 6\r\n\r",
        "\n",
        bytes.subarray(0, 2),
        bytes.subarray(2),
      ]);
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-test")).toBe("yes");
    expect(await collectText(response.body)).toBe("ação");
  });

  test("EOF before complete headers is retryable", async () => {
    await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200");
    });
    await expect(sizedText()).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test.each(["", "{}"])("rejects Content-Length 10 with truncated bytes %j", async (text) => {
    const fixture = await startHttpFixture(async (socket) => {
      await sendFragments(socket, ["HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n", ...text]);
      socket.end();
    });
    await expect(sizedText()).rejects.toMatchObject({ code: "ECONNRESET" });
    await fixture.closed;
  });

  test.each([
    0, 2,
  ])("stops exactly at Content-Length %i without waiting for EOF or returning extra bytes", async (length) => {
    const fixture = await startHttpFixture((socket) => {
      socket.write(`HTTP/1.1 200 OK\r\nContent-Length: ${length}\r\n\r\nokextra`);
    });
    expect(await sizedText()).toBe("ok".slice(0, length));
    await fixture.closed;
  });

  test.each(["0", "2"])("handles sized body length %s with fragmented gzip", async (length) => {
    const text = length === "0" ? "" : "ok";
    const bytes = gzipSync(text);
    await startHttpFixture(async (socket) => {
      await sendFragments(socket, [
        `HTTP/1.1 200 OK\r\nContent-Encoding: GZip\r\nContent-Length: ${bytes.length}\r\n\r\n`,
        bytes.subarray(0, 3),
        bytes.subarray(3),
      ]);
    });
    expect(await sizedText()).toBe(text);
  });

  test.each([
    "chunked",
    "cHuNkEd",
  ])("decodes %s plus gzip and waits for fragmented trailers", async (coding) => {
    const bytes = gzipSync("ação 漢字");
    await startHttpFixture(async (socket) => {
      await sendFragments(socket, [
        `HTTP/1.1 200 OK\r\nTransfer-Encoding: ${coding}\r\nContent-Encoding: GZIP\r\n\r\n`,
        `${bytes.length.toString(16)};name="a;b"\r`,
        "\n",
        bytes.subarray(0, 3),
        bytes.subarray(3),
        "\r",
        "\n0\r\nX-Trailer: ignored\r",
        "\n\r",
        "\n",
      ]);
    });
    expect(await sizedText()).toBe("ação 漢字");
  });

  test("a complete gzip member cannot hide a truncated Content-Length body", async () => {
    const bytes = gzipSync("ok");
    await startHttpFixture((socket) => {
      socket.end(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Length: ${bytes.length + 5}\r\nContent-Encoding: gzip\r\n\r\n`,
          ),
          bytes,
        ]),
      );
    });
    await expect(sizedText()).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test("does not mistake content coding substrings for gzip", async () => {
    await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Encoding: xgzip\r\nContent-Length: 2\r\n\r\nok");
    });
    expect(await sizedText()).toBe("ok");
  });

  test.each([
    "5\r\nhe",
    "2\r\nok\r\n",
    "2\r\nokXX0\r\n\r\n",
    "2junk\r\nok\r\n0\r\n\r\n",
    "0\r\nX-Trailer: value\r\n",
  ])("rejects broken chunked wire %j", async (body) => {
    const fixture = await startHttpFixture(async (socket) => {
      await sendFragments(socket, ["HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n", body]);
      socket.end();
    });
    await expect(sizedText()).rejects.toMatchObject({ code: "ECONNRESET" });
    await fixture.closed;
  });

  test("accepts a close-delimited response at clean EOF", async () => {
    await startHttpFixture(async (socket) => {
      await sendFragments(socket, ["HTTP/1.1 200 OK\r\n\r\none", "two"]);
      socket.end();
    });
    expect(await sizedText()).toBe("onetwo");
  });

  test.each([
    true,
    false,
  ])("skips 100 and 103 with preserved buffered bytes; coalesced=%j", async (coalesced) => {
    const heads = [
      "HTTP/1.1 100 Continue\r\n\r\n",
      "HTTP/1.1 103 Early Hints\r\nX-Hint: yes\r\n\r\n",
      "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nX-Final: yes\r\n\r\nok",
    ];
    await startHttpFixture(async (socket) => {
      await sendFragments(socket, coalesced ? [heads.join("")] : [...heads.join("")]);
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(response.status).toBe(200);
    expect(response.headers.get("x-final")).toBe("yes");
    expect(response.headers.has("x-hint")).toBe(false);
    expect(await collectText(response.body)).toBe("ok");
  });

  test("rejects 101 upgrade without waiting for a final head or EOF", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
    });
    await expect(sizedText()).rejects.toThrow("protocol upgrade unsupported");
    await fixture.closed;
  });

  test.each([
    [204, ""],
    [304, ""],
    [204, "Content-Length: 100\r\nContent-Encoding: gzip\r\n"],
    [304, "Content-Length: 100\r\nContent-Encoding: gzip\r\n"],
  ] as const)("completes %i without body or EOF with metadata %j", async (status, metadata) => {
    const fixture = await startHttpFixture((socket) => {
      socket.write(`HTTP/1.1 ${status} No Body\r\nConnection: keep-alive\r\n${metadata}\r\n`);
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(response.status).toBe(status);
    expect(await collectText(response.body)).toBe("");
    await fixture.closed;
  });
});

describe("body cancellation and error collection", () => {
  test("consumer break closes an unfinished response", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nok\r\n");
    });
    const response = await sendSizedRequest(requestInput(), 1);
    for await (const bytes of response.body) {
      expect(Buffer.from(bytes).toString()).toBe("ok");
      break;
    }
    await fixture.closed;
  });

  test("return before the first next also closes the socket", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n");
    });
    const response = await sendSizedRequest(requestInput(), 1);
    const iterator = response.body[Symbol.asyncIterator]();
    expect((await iterator.return?.())?.done).toBe(true);
    await fixture.closed;
  });

  test("return settles a pending next by closing the socket immediately", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n");
    });
    const response = await sendSizedRequest(requestInput(), 1);
    const iterator = response.body[Symbol.asyncIterator]();
    const reading = iterator.next().catch((error: unknown) => error);
    await iterator.return?.();
    expect(await reading).toBeInstanceOf(Error);
    await fixture.closed;
  });

  test("abort after headers rejects the pending read and releases its socket", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n");
    });
    const abort = new AbortController();
    const response = await sendSizedRequest(requestInput({ abortSignal: abort.signal }), 1);
    const reading = collectText(response.body);
    abort.abort();
    await expect(reading).rejects.toThrow();
    await fixture.closed;
  });

  test("error idle timeout closes a socket whose next is pending", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write(
        "HTTP/1.1 429 Slow\r\nRetry-After: 2\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nerror\r\n",
      );
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await collectErrorBody(response.body)).toBe("error");
    await fixture.closed;
    expect(fixture.isClosed()).toBe(true);
  }, 2500);

  test("error first-byte deadline closes a socket that never sends a body", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write("HTTP/1.1 500 Error\r\nContent-Length: 10\r\n\r\n");
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(await collectErrorBody(response.body)).toBe("");
    await fixture.closed;
    expect(fixture.isClosed()).toBe(true);
  }, 10000);

  test("error cap truncates oversized wire chunks and closes an open peer", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.write(
        `HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\n\r\n${(100 * 1024).toString(16)}\r\n${"x".repeat(100 * 1024)}\r\n`,
      );
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(await collectErrorBody(response.body)).toBe("x".repeat(65536));
    await fixture.closed;
  });

  test("gzip error idle timeout also releases the pending inflater and socket", async () => {
    const bytes = gzipSync("error");
    const fixture = await startHttpFixture(async (socket) => {
      await sendFragments(socket, [
        "HTTP/1.1 500 Error\r\nTransfer-Encoding: chunked\r\nContent-Encoding: gzip\r\n\r\n",
        `${bytes.length.toString(16)}\r\n`,
        bytes,
        "\r\n",
      ]);
    });
    const response = await sendSizedRequest(requestInput(), 1);
    expect(await collectErrorBody(response.body)).toBe("error");
    await fixture.closed;
  }, 2500);
});

describe("CodeAssist transport consumers", () => {
  test("RPC keeps exact POST header order and UTF-8 Content-Length", async () => {
    const fixture = await startHttpFixture((socket) => {
      const bytes = gzipSync('{"ok":true}');
      socket.write(
        Buffer.concat([
          Buffer.from(
            `HTTP/1.1 200 OK\r\nContent-Encoding: GZIP\r\nContent-Length: ${bytes.length}\r\n\r\n`,
          ),
          bytes,
        ]),
      );
    });
    const body = { prompt: "ação 漢字" };
    const response = await callCodeAssist({
      url: "https://localhost/rpc",
      accessToken: "fixture-token",
      body,
    });
    expect(response).toMatchObject({ status: 200, ok: true, text: '{"ok":true}' });
    const payload = Buffer.from(JSON.stringify(body));
    expect(fixture.received()).toEqual(
      Buffer.concat([
        Buffer.from(
          `POST /rpc HTTP/1.1\r\nHost: localhost\r\nUser-Agent: ${userAgent()}\r\nContent-Length: ${payload.length}\r\nAuthorization: Bearer fixture-token\r\nContent-Type: application/json\r\nAccept-Encoding: gzip\r\n\r\n`,
        ),
        payload,
      ]),
    );
  });

  test("RPC GET sends no body or Content-Length and preserves error status", async () => {
    const fixture = await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 3\r\n\r\nbad");
    });
    const response = await callCodeAssist({
      url: "https://localhost/rpc",
      accessToken: "fixture-token",
    });
    expect(response).toMatchObject({ status: 403, ok: false, text: "bad" });
    expect(fixture.received().toString()).toBe(
      `GET /rpc HTTP/1.1\r\nHost: localhost\r\nUser-Agent: ${userAgent()}\r\nAuthorization: Bearer fixture-token\r\nAccept-Encoding: gzip\r\n\r\n`,
    );
  });

  test("RPC rejects valid JSON when the HTTP body was truncated", async () => {
    await startHttpFixture((socket) => {
      socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\n{}");
    });
    await expect(
      callCodeAssist({ url: "https://localhost/rpc", accessToken: "fixture-token" }),
    ).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test("stream headers stay ordered and finished SSE survives fragmented wire and trailers", async () => {
    const fixture = await startHttpFixture(async (socket) => {
      await sendFragments(socket, [
        "HTTP/1.1 200 OK\r\nTransfer-Encoding: Chunked\r\n\r\n",
        ...chunkedBody(FINISHED_EVENT),
      ]);
    });
    const headerLines = Object.entries(
      buildInferenceHeaders({ bearer: "Bearer fixture-token" }),
    ).map(([name, value]) => `${name}: ${value}`);
    const payload = Buffer.from('{"prompt":"ação"}');
    const response = await sendChunkedRequest(requestInput({ headerLines, payload }));
    const events = await Array.fromAsync(translateResponseAntigravity(response.body));
    expect(events).toContainEqual({ kind: "text_delta", text: "ok" });
    expect(events).toContainEqual({ kind: "message_stop", stop_reason: "stop" });
    expect(fixture.received()).toEqual(
      Buffer.concat([
        Buffer.from(
          `POST /rpc?q=a%20b HTTP/1.1\r\nHost: localhost\r\nUser-Agent: ${userAgent()}\r\nTransfer-Encoding: chunked\r\nAuthorization: Bearer fixture-token\r\nContent-Type: application/json\r\nAccept-Encoding: gzip\r\n\r\n${payload.length.toString(16)}\r\n`,
        ),
        payload,
        Buffer.from("\r\n0\r\n\r\n"),
      ]),
    );
  });

  test("finished provider SSE still rejects a missing HTTP terminal chunk", async () => {
    await startHttpFixture((socket) => {
      socket.end(
        `HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n${Buffer.byteLength(FINISHED_EVENT).toString(16)}\r\n${FINISHED_EVENT}\r\n`,
      );
    });
    const response = await sendChunkedRequest(
      requestInput({ headerLines: ["Transfer-Encoding: chunked"] }),
    );
    await expect(
      Array.fromAsync(translateResponseAntigravity(response.body)),
    ).rejects.toMatchObject({ code: "ECONNRESET" });
  });

  test("SSE parser retains split UTF-8, CRLF, comments and bare error JSON", async () => {
    const data = Buffer.from(
      ': ping\r\n\r\nid: 1\r\nevent: delta\r\ndata: ação\r\n\r\n{"error":"fixture"}\n\n',
    );
    const frames = await Array.fromAsync(
      parseSse(byteParts(...Array.from(data, (byte) => Buffer.from([byte])))),
    );
    expect(frames).toEqual([
      { data: "", isComment: true },
      { data: "ação", id: "1", event: "delta" },
      { data: '{"error":"fixture"}' },
    ]);
  });
});
