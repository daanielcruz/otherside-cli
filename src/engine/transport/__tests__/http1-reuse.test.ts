import { expect, it, spyOn } from "bun:test";
import type { Socket } from "node:net";
import * as tls from "node:tls";
import {
  FIXTURE_TLS,
  isolateTransportFixtures,
} from "@/engine/transport/__tests__/http1-fixture.ts";
import { collectText, sendSizedRequest } from "@/engine/transport/http1-socket.ts";
import * as relay from "@/engine/transport/tls-relay.ts";

const baseOpen = relay.openRelayedConnection;
isolateTransportFixtures();

it("reuses fully consumed connections only inside the same session and authorization", async () => {
  let connections = 0;
  let requests = 0;
  const sockets = new Set<tls.TLSSocket>();
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    connections++;
    sockets.add(socket);
    socket.on("error", () => {});
    let pending = Buffer.alloc(0);
    socket.on("data", (data) => {
      pending = Buffer.concat([pending, Buffer.from(data)]);
      while (true) {
        const end = pending.indexOf("\r\n\r\n");
        if (end < 0) return;
        const length = Number(
          /content-length: (\d+)/i.exec(pending.subarray(0, end).toString())?.[1] ?? 0,
        );
        if (pending.length < end + 4 + length) return;
        pending = pending.subarray(end + 4 + length);
        requests++;
        socket.write(
          requests === 1
            ? "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nOK\r\n0\r\n\r\n"
            : "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK",
        );
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing fixture address");
  const input = {
    url: new URL(`https://localhost:${address.port}/rpc`),
    headerLines: ["Authorization: Bearer fixture-one"],
    payload: Buffer.from("{}"),
    poolPartition: "session-one",
  };
  const clients: Socket[] = [];
  const spy = spyOn(relay, "openRelayedConnection").mockImplementation(async (target, signal) => {
    const socket = await baseOpen(target, signal);
    clients.push(socket);
    return socket;
  });
  try {
    const first = new AbortController();
    const firstResponse = await sendSizedRequest({ ...input, abortSignal: first.signal }, 0);
    const firstReader = firstResponse.body[Symbol.asyncIterator]();
    expect(await collectText(firstResponse.body)).toBe("OK");
    const events = ["readable", "error", "end", "close", "finish"];
    const before = events.map((event) => clients[0]?.listenerCount(event));
    first.abort();
    const secondResponse = await sendSizedRequest(input, 0);
    await firstReader.return?.();
    expect(await collectText(secondResponse.body)).toBe("OK");
    expect(events.map((event) => clients[0]?.listenerCount(event))).toEqual(before);
    expect(connections).toBe(1);
    clients[0]?.unshift(Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nBAD"));
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(2);
    expect(
      await collectText(
        (await sendSizedRequest({ ...input, poolPartition: "session-two" }, 0)).body,
      ),
    ).toBe("OK");
    expect(
      await collectText(
        (
          await sendSizedRequest(
            { ...input, headerLines: ["Authorization: Bearer fixture-two"] },
            0,
          )
        ).body,
      ),
    ).toBe("OK");
    expect(connections).toBe(4);
    expect(requests).toBe(5);
    const parallel = await Promise.all([sendSizedRequest(input, 0), sendSizedRequest(input, 0)]);
    expect(await Promise.all(parallel.map((response) => collectText(response.body)))).toEqual([
      "OK",
      "OK",
    ]);
    expect(connections).toBe(5);
    expect(requests).toBe(7);
    const stillReading = await sendSizedRequest(input, 0);
    expect(
      await collectText((await sendSizedRequest({ ...input, freshConnection: true }, 0)).body),
    ).toBe("OK");
    expect(await collectText(stillReading.body)).toBe("OK");
    expect(await collectText((await sendSizedRequest(input, 0)).body)).toBe("OK");
    expect(connections).toBe(7);
    expect(
      await collectText(
        (await sendSizedRequest({ ...input, poolPartition: "session-two" }, 0)).body,
      ),
    ).toBe("OK");
    expect(connections).toBe(7);
  } finally {
    spy.mockRestore();
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});
