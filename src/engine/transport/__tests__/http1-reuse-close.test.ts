import { expect, it } from "bun:test";
import * as tls from "node:tls";
import {
  FIXTURE_TLS,
  isolateTransportFixtures,
} from "@/engine/transport/__tests__/http1-fixture.ts";
import { collectText, sendSizedRequest } from "@/engine/transport/http1-socket.ts";

isolateTransportFixtures();

it("does not reuse a connection the server marks for closure", async () => {
  let connections = 0;
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    connections++;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.end("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Length: 2\r\n\r\nOK"),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const input = {
    url: new URL(`https://localhost:${address.port}/rpc`),
    headerLines: ["Authorization: Bearer fixture"],
    payload: Buffer.from("{}"),
    poolPartition: "session",
  };
  try {
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

it("opens a fresh connection when an idle peer goes away", async () => {
  let connections = 0;
  const sockets = new Set<tls.TLSSocket>();
  let firstPeerClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    firstPeerClosed = resolve;
  });
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    connections++;
    const first = connections === 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK");
      if (first)
        setTimeout(() => {
          socket.end();
          firstPeerClosed();
        }, 30);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const input = {
    url: new URL(`https://localhost:${address.port}/rpc`),
    headerLines: ["Authorization: Bearer fixture"],
    payload: Buffer.from("{}"),
    poolPartition: "session",
  };
  try {
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    await closed;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

it("discards a connection whose response is truncated", async () => {
  let connections = 0;
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    const index = ++connections;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.end(
        index === 1
          ? "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nOK"
          : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK",
      ),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const input = {
    url: new URL(`https://localhost:${address.port}/rpc`),
    headerLines: ["Authorization: Bearer fixture"],
    payload: Buffer.from("{}"),
    poolPartition: "session",
  };
  try {
    await expect(collectText((await sendSizedRequest(input, 0)).body)).rejects.toThrow();
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

it("rejects a malformed content length instead of returning a partial response", async () => {
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => socket.write("HTTP/1.1 200 OK\r\nContent-Length: 1e3\r\n\r\nOK"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  try {
    await expect(
      sendSizedRequest(
        {
          url: new URL(`https://localhost:${address.port}/rpc`),
          headerLines: ["Authorization: Bearer fixture"],
          payload: Buffer.from("{}"),
          poolPartition: "session",
        },
        0,
      ),
    ).rejects.toThrow("invalid content length");
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

it.each([
  { headers: "Content-Length: 5\r\nContent-Length: 2\r\n", error: true },
  { headers: "Connection: close\r\nConnection: keep-alive\r\nContent-Length: 2\r\n", error: false },
])("handles duplicate framing and connection headers safely: $headers", async ({
  headers,
  error,
}) => {
  let connections = 0;
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    const first = ++connections === 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.write(`HTTP/1.1 200 OK\r\n${first ? headers : "Content-Length: 2\r\n"}\r\nOK`),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const input = {
    url: new URL(`https://localhost:${address.port}/rpc`),
    headerLines: ["Authorization: Bearer fixture"],
    payload: Buffer.from("{}"),
    poolPartition: "session",
  };
  try {
    const first = sendSizedRequest(input, 0);
    if (error) await expect(first).rejects.toThrow("conflicting content lengths");
    else expect(await collectText((await first).body)).toBe("OK");
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
