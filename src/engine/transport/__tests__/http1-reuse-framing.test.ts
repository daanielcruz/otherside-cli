import { expect, it } from "bun:test";
import * as tls from "node:tls";
import {
  FIXTURE_TLS,
  isolateTransportFixtures,
} from "@/engine/transport/__tests__/http1-fixture.ts";
import { collectText, sendSizedRequest } from "@/engine/transport/http1-socket.ts";

isolateTransportFixtures();

it.each([
  {
    name: "ambiguous transfer",
    reply: "HTTP/1.1 200 OK\r\nTransfer-Encoding: gzip\r\nContent-Length: 2\r\n\r\nOK",
    error: true,
    expected: "",
  },
  {
    name: "chunked not last",
    reply: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked, gzip\r\n\r\nOK",
    error: true,
    expected: "",
  },
  {
    name: "excess fixed body",
    reply: "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOKX",
    error: false,
    expected: "OK",
  },
  {
    name: "excess chunked body",
    reply: "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nOK\r\n0\r\n\r\nX",
    error: false,
    expected: "OK",
  },
  {
    name: "excess empty body",
    reply: "HTTP/1.1 204 No Content\r\n\r\nX",
    error: false,
    expected: "",
  },
])("does not reuse a response with $name", async ({ reply, error, expected }) => {
  let connections = 0;
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    const first = ++connections === 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () =>
      socket.write(first ? reply : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK"),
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
    if (error) await expect(first).rejects.toThrow("unsupported or ambiguous transfer encoding");
    else expect(await collectText((await first).body)).toBe(expected);
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

it("discards an idle connection if unexpected bytes arrive later", async () => {
  let connections = 0;
  let sent: () => void = () => {};
  const extraSent = new Promise<void>((resolve) => {
    sent = resolve;
  });
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    const first = ++connections === 1;
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("data", () => {
      socket.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK");
      if (first)
        setTimeout(() => {
          socket.write("X");
          sent();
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
    await extraSent;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
