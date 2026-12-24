import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FIXTURE_TLS } from "@/engine/transport/__tests__/http1-fixture.ts";

// Sends Anthropic requests of the standard sign-in and of two extra sign-ins
// through the real stream to a loopback listener. `pool` prints which
// connection carried each request; `hello` prints the handshake a standard and
// an extra request each opened with.
const mode = process.argv[2] === "hello" ? "hello" : "pool";

const root = mkdtempSync(join(tmpdir(), "connection-pool-"));
process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(root, "sessions");
process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";

let connections = 0;
const server = createHttpsServer(FIXTURE_TLS, (request, response) => {
  const socket = request.socket as typeof request.socket & { fixtureId?: number };
  response.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_fixture" });
  response.end(`data: {"connection":${socket.fixtureId ?? 0}}\n\n`);
});
server.on("secureConnection", (socket: { fixtureId?: number }) => {
  connections += 1;
  socket.fixtureId = connections;
});
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
const hellos: Buffer[] = [];
const recorder = createTcpServer((socket) => {
  socket.once("data", (data) => {
    hellos.push(Buffer.from(data));
    socket.destroy();
  });
});
await new Promise<void>((resolve) => recorder.listen(0, "127.0.0.1", resolve));
const port = (listener: { address(): unknown }) => (listener.address() as { port: number }).port;

const devtools = join(root, "devtools.json");
writeFileSync(
  devtools,
  JSON.stringify({
    version: 1,
    providers: {
      anthropic: {
        messages: `https://localhost:${port(mode === "hello" ? recorder : server)}/v1/messages?beta=true`,
      },
    },
  }),
);
process.env.OTHERSIDE_DEVTOOLS_CONFIG = devtools;

const { saveFor } = await import("@/kernel/storage/credentials.ts");
const { addExtraSignIn } = await import("@/kernel/storage/extra-sign-ins.ts");
const { openSessionSignIns } = await import("@/engine/accounts/session-sign-in.ts");
await import("@/engine/providers/bootstrap.ts");
const { anthropicStream } = await import("@/engine/providers/anthropic/stream.ts");

await saveFor("anthropic", { apiKey: "fixture-pool-standard" });
for (const apiKey of ["fixture-pool-one", "fixture-pool-two"])
  await addExtraSignIn("anthropic", () => ({
    kind: "api_key",
    addedAt: "2026-11-12T00:00:00.000Z",
    install: { deviceId: "f".repeat(64) },
    credential: { apiKey },
  }));
openSessionSignIns("pool-one", { anthropic: "x1" });
openSessionSignIns("pool-two", { anthropic: "x2" });

async function send(sessionId: string): Promise<number> {
  const ctx = {
    provider: "anthropic",
    model: "claude-fable-5-2",
    effort: null,
    permissionMode: "default",
    sessionId,
    cwd: root,
  } as const;
  let text = "";
  for await (const chunk of anthropicStream(
    ctx,
    { model: "claude-fable-5-2" },
    new AbortController().signal,
  ))
    text += new TextDecoder().decode(chunk);
  return Number(/"connection":(\d+)/.exec(text)?.[1] ?? 0);
}

/** The handshake without its random parts: cipher suites and extension types and lengths. */
function handshakeShape(hello: Buffer): string {
  let at = 5 + 4 + 2 + 32;
  at += 1 + (hello[at] ?? 0);
  const suites = hello.readUInt16BE(at);
  const ciphers = hello.subarray(at + 2, at + 2 + suites).toString("hex");
  at += 2 + suites;
  at += 1 + (hello[at] ?? 0);
  const end = at + 2 + hello.readUInt16BE(at);
  at += 2;
  const extensions: string[] = [];
  while (at < end) {
    const type = hello.readUInt16BE(at);
    const length = hello.readUInt16BE(at + 2);
    const grease = (type & 0x0f0f) === 0x0a0a;
    extensions.push(grease ? "grease" : `${type}:${type === 0x15 ? "padding" : length}`);
    at += 4 + length;
  }
  return `${ciphers.replace(/([0-9a-f])a\1a/g, "grease")}|${extensions.join(",")}`;
}

if (mode === "hello") {
  for (const session of ["pool-standard", "pool-one"]) await send(session).catch(() => 0);
  process.stdout.write(`${JSON.stringify({ hellos: hellos.map(handshakeShape) })}\n`);
} else {
  const carried: Record<string, number[]> = { standard: [], one: [], two: [] };
  for (const [name, session] of [
    ["standard", "pool-standard"],
    ["one", "pool-one"],
    ["standard", "pool-standard"],
    ["two", "pool-two"],
    ["one", "pool-one"],
    ["standard", "pool-standard"],
  ] as const)
    carried[name]?.push(await send(session));
  process.stdout.write(`${JSON.stringify({ carried, connections })}\n`);
}
server.close();
recorder.close();
process.exit(0);
