// A link that stalls an upload: relays TCP between a client and `target`, and once
// the client has sent more than a handshake's worth of bytes, stops reading for
// `stallMs` (the whole process blocks, so the kernel buffers fill and the client's
// writes wait). Prints its port on stdout.
// Usage: bun slow-link-relay.ts <target-port> <stall-ms>
import * as net from "node:net";

const targetPort = Number(process.argv[2]);
const stallMs = Number(process.argv[3]);
const HANDSHAKE_BYTES = 64 * 1024;
const blocker = new Int32Array(new SharedArrayBuffer(4));

const server = net.createServer((client) => {
  const target = net.connect({ host: "127.0.0.1", port: targetPort });
  let forwarded = 0;
  let stalled = false;
  client.on("data", (data) => {
    target.write(data);
    forwarded += data.length;
    if (!stalled && forwarded > HANDSHAKE_BYTES) {
      stalled = true;
      Atomics.wait(blocker, 0, 0, stallMs);
    }
  });
  target.on("data", (data) => client.write(data));
  client.on("close", () => target.destroy());
  target.on("close", () => client.destroy());
  client.on("error", () => {});
  target.on("error", () => {});
});
server.listen(0, "127.0.0.1", () => {
  const address = server.address();
  if (address && typeof address !== "string") console.log(address.port);
});
