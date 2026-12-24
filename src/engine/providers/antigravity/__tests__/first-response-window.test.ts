import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import type { Subprocess } from "bun";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { buildProvider } from "@/engine/contract/build.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  FIXTURE_TLS,
  isolateTransportFixtures,
} from "@/engine/transport/__tests__/http1-fixture.ts";
import { streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { sendChunkedRequest } from "@/engine/transport/http1-socket.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();
isolateTransportFixtures();

const SECOND = 1_000;
const WINDOW_MS = 60 * SECOND;
// Service-side seconds run twenty times faster, and so does every wait the client
// arms of a second or more: the window, the retry delay and the service's own pauses.
const TIME_SCALE = 20;

const realSetTimeout = globalThis.setTimeout;

function compressTime(): void {
  globalThis.setTimeout = ((handler: () => void, ms?: number, ...rest: unknown[]) =>
    realSetTimeout(
      handler,
      (ms ?? 0) >= SECOND ? (ms ?? 0) / TIME_SCALE : ms,
      ...rest,
    )) as typeof setTimeout;
}

const FINISHED_REPLY = `data: ${JSON.stringify({
  response: {
    candidates: [
      {
        content: { role: "model", parts: [{ text: "Done." }] },
        finishReason: "STOP",
      },
    ],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
  },
})}\r\n\r\n`;

/** How the service answers the nth streamed request. */
interface Answer {
  /** Seconds after the whole request arrived before the headers go out; null never answers. */
  headersAfter: number | null;
}

interface Service {
  port: number;
  requests: () => number;
  /** Whether each later request found the previous request's connection already closed. */
  previousClosed: () => boolean[];
  close: () => Promise<void>;
}

const BODY_END = Buffer.from("\r\n0\r\n\r\n");

function chunk(text: string): string {
  return `${Buffer.byteLength(text).toString(16)}\r\n${text}\r\n`;
}

async function startService(answer: (request: number) => Answer): Promise<Service> {
  let requests = 0;
  const sockets = new Set<Socket>();
  const requestSockets: tls.TLSSocket[] = [];
  const previousClosed: boolean[] = [];
  const server = tls.createServer(FIXTURE_TLS, (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    let head = "";
    // Only the head and the last bytes are kept: the body can be tens of megabytes.
    let pending = Buffer.alloc(0);
    let plan: Answer | null = null;
    const onData = (data: Buffer): void => {
      pending = Buffer.concat([pending, data]);
      if (!head) {
        const headEnd = pending.indexOf("\r\n\r\n");
        if (headEnd < 0) return;
        head = pending.subarray(0, headEnd).toString("latin1");
        pending = pending.subarray(headEnd + 4);
      }
      if (!pending.includes(BODY_END)) {
        pending = pending.subarray(Math.max(0, pending.length - BODY_END.length));
        return;
      }
      socket.off("data", onData);
      if (!head.includes(":streamGenerateContent")) {
        socket.end("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      requests += 1;
      const previous = requestSockets.at(-1);
      if (previous) previousClosed.push(previous.destroyed);
      requestSockets.push(socket);
      if (plan === null || plan.headersAfter === null) return;
      setTimeout(() => {
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${chunk(FINISHED_REPLY)}0\r\n\r\n`,
        );
      }, plan.headersAfter * SECOND);
    };
    // One request per connection: the plan of the next request is this connection's.
    plan = answer(requests + 1);
    socket.on("data", onData);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("service has no port");
  return {
    port: address.port,
    requests: () => requests,
    previousClosed: () => previousClosed,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let root: string;
let service: Service | null = null;
let relay: Subprocess | null = null;
const savedEnv = {
  config: process.env.OTHERSIDE_CONFIG_DIR,
  devtools: process.env.OTHERSIDE_DEVTOOLS_CONFIG,
  byteTimeout: process.env.OTHERSIDE_STREAM_IDLE_TIMEOUT_MS,
};

// The first request starts the relay program, which takes real seconds however fast
// the clock of a test runs.
beforeAll(async () => {
  const origin = await startService(() => ({ headersAfter: 0 }));
  await sendChunkedRequest({
    url: new URL(`https://localhost:${origin.port}/v1internal:streamGenerateContent`),
    headerLines: ["Transfer-Encoding: chunked"],
    payload: Buffer.from("{}"),
  });
  await origin.close();
});

beforeEach(() => {
  delete process.env.OTHERSIDE_STREAM_IDLE_TIMEOUT_MS;
  root = mkdtempSync(join(tmpdir(), "first-response-window-"));
  const configDir = join(root, "config");
  mkdirSync(configDir);
  process.env.OTHERSIDE_CONFIG_DIR = configDir;
  writeFileSync(
    join(configDir, "credentials.json"),
    JSON.stringify({
      antigravity: {
        accessToken: "fixture-access-token",
        refreshToken: "fixture-refresh-token",
        expiresAt: Date.now() + 86_400_000,
        projectId: "fixture-project",
      },
    }),
    { mode: 0o600 },
  );
  compressTime();
});

afterEach(async () => {
  globalThis.setTimeout = realSetTimeout;
  relay?.kill();
  await relay?.exited;
  relay = null;
  await service?.close();
  service = null;
  resetDevtoolsForTest();
  if (savedEnv.config === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedEnv.config;
  if (savedEnv.devtools === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  else process.env.OTHERSIDE_DEVTOOLS_CONFIG = savedEnv.devtools;
  if (savedEnv.byteTimeout === undefined) delete process.env.OTHERSIDE_STREAM_IDLE_TIMEOUT_MS;
  else process.env.OTHERSIDE_STREAM_IDLE_TIMEOUT_MS = savedEnv.byteTimeout;
  removeScratch(root);
});

/** A link to the service that stops carrying the upload for `stallSeconds` once it has begun. */
async function stallingLink(stallSeconds: number, servicePort: number): Promise<number> {
  const link = Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "slow-link-relay.ts"),
      String(servicePort),
      String((stallSeconds * SECOND) / TIME_SCALE),
    ],
    { stdout: "pipe" },
  );
  relay = link;
  const first = await link.stdout.getReader().read();
  return Number(new TextDecoder().decode(first.value).trim());
}

async function serve(
  answer: (request: number) => Answer,
  stallUploadSeconds?: number,
): Promise<Service> {
  service = await startService(answer);
  const port =
    stallUploadSeconds === undefined
      ? service.port
      : await stallingLink(stallUploadSeconds, service.port);
  const devtools = join(root, "devtools.json");
  writeFileSync(
    devtools,
    JSON.stringify({
      version: 1,
      providers: { antigravity: { base: `https://localhost:${port}` } },
    }),
  );
  process.env.OTHERSIDE_DEVTOOLS_CONFIG = devtools;
  resetDevtoolsForTest();
  return service;
}

interface Outcome {
  events: ProviderEvent[];
  failure: RequestRetryExhaustedError | null;
  /** Service-side seconds from the first request to the end. */
  serviceSeconds: number;
}

async function send(body: Record<string, unknown>): Promise<Outcome> {
  const ctx = {
    provider: "antigravity",
    model: "gemini-4-carbon",
    effort: "medium",
    sessionId: "first-response-window",
  } as RequestContext;
  const startedAt = performance.now();
  const events: ProviderEvent[] = [];
  let failure: RequestRetryExhaustedError | null = null;
  try {
    for await (const event of streamWithRetry(ctx, buildProvider(config), () => body, {
      maxAttempts: 2,
    })) {
      events.push(event);
    }
  } catch (error) {
    if (!(error instanceof RequestRetryExhaustedError)) throw error;
    failure = error;
  }
  return {
    events,
    failure,
    serviceSeconds: ((performance.now() - startedAt) * TIME_SCALE) / SECOND,
  };
}

function request(includeThoughts: boolean, filler = ""): Record<string, unknown> {
  return {
    contents: [{ role: "user", parts: [{ text: `Check the environment.${filler}` }] }],
    generationConfig: {
      maxOutputTokens: 262_144,
      thinkingConfig: { includeThoughts, thinkingLevel: "MEDIUM" },
    },
  };
}

const retries = (events: ProviderEvent[]) =>
  events.flatMap((event) =>
    event.kind === "retry_status" ? [`${event.attempt}/${event.maxAttempts}`] : [],
  );

describe("the first-response window on a request that streams thoughts", () => {
  it("lets headers that arrive at 90 s through without a retry", async () => {
    const fake = await serve(() => ({ headersAfter: 90 }));
    const outcome = await send(request(true));
    expect(fake.requests()).toBe(1);
    expect(retries(outcome.events)).toEqual([]);
    expect(outcome.events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  }, 20_000);

  it("retries on a fresh connection when the shared byte deadline expires", async () => {
    globalThis.setTimeout = realSetTimeout;
    process.env.OTHERSIDE_STREAM_IDLE_TIMEOUT_MS = "500";
    const fake = await serve((n) => ({ headersAfter: n === 1 ? null : 1 }));
    const outcome = await send(request(true));
    expect(fake.requests()).toBe(2);
    expect(fake.previousClosed()).toEqual([true]);
    expect(retries(outcome.events)).toEqual(["1/2"]);
    expect(outcome.failure).toBeNull();
    expect(outcome.events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  }, 20_000);

  it("ends with one visible error when the retry gets no headers either", async () => {
    globalThis.setTimeout = realSetTimeout;
    process.env.OTHERSIDE_STREAM_IDLE_TIMEOUT_MS = "500";
    const fake = await serve(() => ({ headersAfter: null }));
    const outcome = await send(request(true));
    expect(fake.requests()).toBe(2);
    expect(retries(outcome.events)).toEqual(["1/2"]);
    expect(outcome.failure?.message).toContain("stream idle");
    expect(outcome.events.some((event) => event.kind === "error")).toBe(false);
  }, 40_000);

  it("allows a slow upload and the subsequent wait for headers", async () => {
    // The body outgrows the socket buffers, so the upload lasts as long as the link
    // stalls it: 70 s, then headers 30 s after it arrives.
    const fake = await serve(() => ({ headersAfter: 30 }), 70);
    const outcome = await send(request(true, " ".repeat(48 * 1024 * 1024)));
    expect(fake.requests()).toBe(1);
    expect(retries(outcome.events)).toEqual([]);
    expect(outcome.serviceSeconds).toBeGreaterThan(WINDOW_MS / SECOND);
    expect(outcome.events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  }, 30_000);
});

describe("a request that does not stream thoughts", () => {
  it("waits past 60 s for its headers untouched", async () => {
    const fake = await serve(() => ({ headersAfter: 90 }));
    const outcome = await send(request(false));
    expect(fake.requests()).toBe(1);
    expect(retries(outcome.events)).toEqual([]);
    expect(outcome.serviceSeconds).toBeGreaterThan(90);
    expect(outcome.events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  }, 20_000);
});
