import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket as WsClient } from "ws";
import { buildProvider } from "@/engine/contract/build.ts";
import { config } from "@/engine/providers/codex/config.ts";
import { clearSessionState } from "@/engine/providers/codex/transport/state.ts";
import {
  getSocketPoolForTest,
  type ReusableSocket,
} from "@/engine/providers/codex/transport/ws-socket-pool.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { providerRouteability } from "@/engine/session/usage/provider-routeability.ts";
import { type StreamRunner, streamWithRetry } from "@/engine/transport/_infra/classify/retry.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

const SESSION_ID = "sess-ws-overloaded";
const SOCKET_KEY = `${SESSION_ID}::main`;
const MODEL = "gpt-6.1-sol";

type SocketScript = "overloaded" | "success";

class FakeWs extends EventEmitter {
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sentFrames: Array<Record<string, unknown>> = [];
  closed = false;

  send(data: string | Buffer): void {
    const text = typeof data === "string" ? data : data.toString("utf8");
    const frame = JSON.parse(text) as Record<string, unknown>;
    this.sentFrames.push(frame);
    this.emit("outbound", frame);
  }

  ping(): void {}

  close(): void {
    this.closed = true;
    this.readyState = 3;
    this.emit("disposed");
  }

  terminate(): void {
    this.close();
  }
}

function frame(value: object): Buffer {
  return Buffer.from(JSON.stringify(value));
}

function replyFrames(script: SocketScript, responseId: string): Buffer[] {
  const created = frame({ type: "response.created", response: { id: responseId } });
  if (script === "overloaded") {
    return [
      created,
      frame({
        type: "response.failed",
        response: {
          id: responseId,
          status: "failed",
          error: {
            code: "server_is_overloaded",
            message: "Our servers are currently overloaded. Please try again later.",
          },
        },
      }),
    ];
  }
  return [
    created,
    frame({ type: "response.output_text.delta", item_id: "msg-1", delta: "ok" }),
    frame({
      type: "response.completed",
      response: { id: responseId, status: "completed", output: [] },
    }),
  ];
}

function scriptedSocket(script: SocketScript, index: number): { ws: FakeWs; sock: ReusableSocket } {
  const ws = new FakeWs();
  const sock: ReusableSocket = {
    ws: ws as unknown as WsClient,
    rawCaptureId: `conn-${index}`,
    rawLifecycleContext: { connectionId: `conn-${index}`, sessionId: SESSION_ID },
    consumer: null,
    closeListeners: [],
    errorListeners: [],
    busy: false,
    createdAt: Date.now(),
    disposed: false,
    accountId: "acc-1",
    signIn: "standard",
    lastRequest: null,
    lastResponse: null,
  };
  ws.on("message", (data: Buffer, isBinary: boolean) => sock.consumer?.(data, isBinary));
  ws.on("outbound", (sent: Record<string, unknown>) => {
    if (sent.type !== "response.create") return;
    queueMicrotask(() => {
      for (const reply of replyFrames(script, `response-${index}`)) {
        ws.emit("message", reply, false);
      }
    });
  });
  return { ws, sock };
}

/** Pools the first scripted socket and hands the next one over only once the previous is disposed. */
function poolScriptedSockets(scripts: readonly SocketScript[]): FakeWs[] {
  const pool = getSocketPoolForTest();
  const sockets = scripts.map((script, index) => scriptedSocket(script, index + 1));
  sockets.forEach(({ ws }, index) => {
    const next = sockets[index + 1];
    if (next) ws.once("disposed", () => pool.set(SOCKET_KEY, next.sock));
  });
  const first = sockets[0];
  if (first) pool.set(SOCKET_KEY, first.sock);
  return sockets.map(({ ws }) => ws);
}

function codexRunnerWithoutBackoff(): StreamRunner {
  const provider = buildProvider(config);
  return {
    startStreamAttempt: provider.startStreamAttempt,
    recoverableError: (err, ctx, attempt) => {
      const decision = provider.recoverableError(err, ctx, attempt);
      return decision.kind === "retry" ? { ...decision, delayMs: 0 } : decision;
    },
  };
}

function makeCtx(): RequestContext {
  return {
    provider: "codex",
    model: MODEL,
    effort: "high",
    permissionMode: "default",
    sessionId: SESSION_ID,
    cwd: "/workspace/fixture",
    turnId: "turn-1",
    agentic: true,
  } as RequestContext;
}

async function runRequest(): Promise<ProviderEvent[]> {
  const ctx = makeCtx();
  const body = { model: MODEL, input: [{ type: "message", role: "user", content: "Hello" }] };
  return Array.fromAsync(streamWithRetry(ctx, codexRunnerWithoutBackoff(), body));
}

describe("Codex WebSocket model at capacity", () => {
  let configDir: string;
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  const savedPrewarm = process.env.OTHERSIDE_CODEX_PREWARM;

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "codex-ws-overloaded-"));
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    process.env.OTHERSIDE_CODEX_PREWARM = "0";
    getSocketPoolForTest().clear();
    clearSessionState(SESSION_ID);
    clearProviderCooldowns();
    await saveFor("codex", {
      accessToken: "test-access-token",
      refreshToken: "test-refresh-token",
      expiresAt: Date.now() + 600_000,
      accountId: "acc-1",
      installationId: "inst-1",
      windowId: "win-1",
    });
  });

  afterEach(() => {
    getSocketPoolForTest().clear();
    clearSessionState(SESSION_ID);
    clearProviderCooldowns();
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedPrewarm === undefined) delete process.env.OTHERSIDE_CODEX_PREWARM;
    else process.env.OTHERSIDE_CODEX_PREWARM = savedPrewarm;
    removeScratch(configDir);
  });

  it("completes on a retry after the server reports it is overloaded", async () => {
    const [, retrySocket] = poolScriptedSockets(["overloaded", "success"]);
    const events = await runRequest();
    expect(events.filter((event) => event.kind === "retry_status")).toMatchObject([
      { attempt: 1, maxAttempts: 4 },
    ]);
    expect(events.filter((event) => event.kind === "text_delta")).toMatchObject([{ text: "ok" }]);
    expect(events.at(-1)).toMatchObject({ kind: "message_stop" });
    expect(retrySocket?.sentFrames).toHaveLength(1);
  });

  it("sends the retry on a fresh socket after disposing the one that failed", async () => {
    const [failedSocket, retrySocket] = poolScriptedSockets(["overloaded", "success"]);
    const failedSocketClosedAtRetry: boolean[] = [];
    retrySocket?.once("outbound", () => {
      failedSocketClosedAtRetry.push(failedSocket?.closed === true);
    });
    await runRequest();
    expect(failedSocket?.sentFrames).toHaveLength(1);
    expect(failedSocketClosedAtRetry).toEqual([true]);
  });

  it("ends with the rate-limited surface once four attempts are spent", async () => {
    const sockets = poolScriptedSockets(["overloaded", "overloaded", "overloaded", "overloaded"]);
    const events = await runRequest();
    expect(sockets.map((socket) => socket.sentFrames.length)).toEqual([1, 1, 1, 1]);
    expect(events.filter((event) => event.kind === "retry_status")).toHaveLength(3);
    expect(events.at(-1)).toMatchObject({
      kind: "quota_exhausted",
      provider: "codex",
      model: MODEL,
      reason: "rate_limited",
    });
    expect((events.at(-1) as { message?: string }).message).toContain(
      `overloaded (codex/${MODEL})`,
    );
  });

  it("cools down only the overloaded model once its attempts are spent", async () => {
    poolScriptedSockets(["overloaded", "overloaded", "overloaded", "overloaded"]);
    await runRequest();
    expect(providerRouteability("codex", undefined, MODEL).cooldown?.model).toBe(MODEL);
    expect(providerRouteability("codex", undefined, "gpt-6-astra").usable).toBe(true);
    expect(providerRouteability("anthropic", undefined, "claude-opus-5-5").usable).toBe(true);
  });
});
