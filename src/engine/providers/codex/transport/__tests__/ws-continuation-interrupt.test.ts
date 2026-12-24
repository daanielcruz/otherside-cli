import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebSocket as WsClient } from "ws";
import { config } from "@/engine/providers/codex/config.ts";
import { translateRequestCodex } from "@/engine/providers/codex/translate.ts";
import {
  clearSessionState,
  getTurnState,
  setTurnState,
} from "@/engine/providers/codex/transport/state.ts";
import { streamWs } from "@/engine/providers/codex/transport/ws.ts";
import {
  buildWsInterruptFrame,
  prepareWsContinuation,
} from "@/engine/providers/codex/transport/ws-frames.ts";
import {
  buildWsFrameRouter,
  CodexWsPreviousResponseNotFoundError,
} from "@/engine/providers/codex/transport/ws-router.ts";
import {
  getSocketPoolForTest,
  type ReusableSocket,
} from "@/engine/providers/codex/transport/ws-socket-pool.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";

class FakeWs extends EventEmitter {
  static OPEN = 1;
  OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sentFrames: Array<Record<string, unknown>> = [];
  closed = false;

  send(data: string | Buffer): void {
    const text = typeof data === "string" ? data : data.toString("utf8");
    const parsed = JSON.parse(text) as Record<string, unknown>;
    this.sentFrames.push(parsed);
    this.emit("outbound", parsed);
  }

  ping(): void {}

  close(): void {
    this.closed = true;
    this.readyState = 3;
  }

  terminate(): void {
    this.closed = true;
    this.readyState = 3;
  }
}

function makeReusableSocket(
  sessionId: string,
  accountId = "acc-1",
  signIn = "standard",
): {
  ws: FakeWs;
  sock: ReusableSocket;
} {
  const ws = new FakeWs();
  const sock: ReusableSocket = {
    ws: ws as unknown as WsClient,
    rawCaptureId: "conn-1",
    rawLifecycleContext: { connectionId: "conn-1", sessionId },
    consumer: null,
    closeListeners: [],
    errorListeners: [],
    busy: false,
    createdAt: Date.now(),
    disposed: false,
    accountId,
    signIn,
    lastRequest: null,
    lastResponse: null,
  };
  ws.on("message", (data: Buffer, isBinary: boolean) => {
    sock.consumer?.(data, isBinary);
  });
  return { ws, sock };
}

function makeCtx(overrides: Partial<RequestContext> = {}): RequestContext {
  return {
    provider: "codex",
    model: "gpt-6.1-terra",
    effort: "high",
    permissionMode: "default",
    sessionId: "sess-ws-cont",
    cwd: "/workspace/fixture",
    turnId: "turn-1",
    agentic: true,
    ...overrides,
  } as RequestContext;
}

describe("Codex WebSocket incremental continuation and turn-state", () => {
  let configDir: string;
  const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  const savedPrewarm = process.env.OTHERSIDE_CODEX_PREWARM;

  beforeEach(async () => {
    configDir = mkdtempSync(join(tmpdir(), "codex-ws-cont-"));
    process.env.OTHERSIDE_CONFIG_DIR = configDir;
    process.env.OTHERSIDE_CODEX_PREWARM = "0";
    getSocketPoolForTest().clear();
    clearSessionState("sess-ws-cont");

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
    clearSessionState("sess-ws-cont");
    if (savedConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = savedConfigDir;
    if (savedPrewarm === undefined) delete process.env.OTHERSIDE_CODEX_PREWARM;
    else process.env.OTHERSIDE_CODEX_PREWARM = savedPrewarm;
    removeScratch(configDir);
  });

  it("never sends on a socket another sign-in of the account opened", async () => {
    const { ws, sock } = makeReusableSocket("sess-ws-cont", "acc-1", "x1");
    getSocketPoolForTest().set("sess-ws-cont::main", sock);
    const savedProxy = process.env.HTTPS_PROXY;
    // The replacement socket's connection is refused at once, on this machine.
    process.env.HTTPS_PROXY = "http://127.0.0.1:1";
    try {
      const ctx = makeCtx();
      const body = { model: ctx.model, input: [{ type: "message", role: "user", content: "Hi" }] };
      await Array.fromAsync(streamWs(ctx, body)).catch(() => []);
    } finally {
      if (savedProxy === undefined) delete process.env.HTTPS_PROXY;
      else process.env.HTTPS_PROXY = savedProxy;
    }
    expect(ws.sentFrames).toEqual([]);
    expect(ws.closed).toBe(true);
  });

  it("waits for prewarm completion before sending the first turn on its response", async () => {
    process.env.OTHERSIDE_CODEX_PREWARM = "1";
    const ctx = makeCtx();
    const { ws, sock } = makeReusableSocket(ctx.sessionId);
    getSocketPoolForTest().set(`${ctx.sessionId}::main`, sock);
    const first = Promise.withResolvers<void>();
    ws.on("outbound", (frame: Record<string, unknown>) => {
      if (frame.generate === false) first.resolve();
      else
        queueMicrotask(() =>
          ws.emit(
            "message",
            Buffer.from(JSON.stringify({ type: "response.completed", response: { id: "result" } })),
            false,
          ),
        );
    });
    const body = { model: ctx.model, input: [{ type: "message", role: "user", content: "hello" }] };
    const completed = Array.fromAsync(streamWs(ctx, body));
    await first.promise;
    expect(ws.sentFrames).toHaveLength(1);
    ws.emit(
      "message",
      Buffer.from(
        JSON.stringify({ type: "response.completed", response: { id: "warm", generate: false } }),
      ),
      false,
    );
    await completed;
    expect(ws.sentFrames).toHaveLength(2);
    expect(ws.sentFrames[1]).toMatchObject({ previous_response_id: "warm", input: body.input });
  });

  it("uses completed aggregate output as the next incremental baseline", async () => {
    const { ws, sock } = makeReusableSocket("sess-ws-cont");
    getSocketPoolForTest().set("sess-ws-cont::main", sock);
    const item = {
      type: "function_call",
      id: "item-read",
      call_id: "call-read",
      name: "Read",
      arguments: '{"file_path":"/workspace/fixture.txt"}',
      status: "completed",
    };
    ws.on("outbound", (frame: Record<string, unknown>) => {
      if (frame.type !== "response.create") return;
      const count = ws.sentFrames.length;
      queueMicrotask(() => {
        ws.emit(
          "message",
          Buffer.from(
            JSON.stringify({ type: "response.created", response: { id: `response-${count}` } }),
          ),
          false,
        );
        ws.emit(
          "message",
          Buffer.from(
            JSON.stringify({
              type: "response.completed",
              response: {
                id: `response-${count}`,
                status: "completed",
                output: count === 1 ? [item] : [],
              },
            }),
          ),
          false,
        );
      });
    });
    const ctx = makeCtx();
    const input = [{ type: "message", role: "user", content: "Read the fixture" }];
    const body = { model: ctx.model, input };
    await Array.fromAsync(streamWs(ctx, body));
    expect(sock.lastResponse?.itemsAdded).toEqual([item]);
    const output = {
      type: "function_call_output",
      call_id: "call-read",
      output: "Fixture contents",
    };
    await Array.fromAsync(streamWs(ctx, { ...body, input: [...input, item, output] }));
    expect(ws.sentFrames[1]?.previous_response_id).toBe("response-1");
    expect(ws.sentFrames[1]?.input).toEqual([output]);
  });

  it("chains previous_response_id with incremental input and echoes x-codex-turn-state within the same turn", async () => {
    const sessionId = "sess-ws-cont";
    const { ws, sock } = makeReusableSocket(sessionId);
    getSocketPoolForTest().set(`${sessionId}::main`, sock);

    ws.on("outbound", (frame: Record<string, unknown>) => {
      if (frame.type !== "response.create") return;
      const callNum = ws.sentFrames.filter((f) => f.type === "response.create").length;
      queueMicrotask(() => {
        if (callNum === 1) {
          ws.emit(
            "message",
            Buffer.from(JSON.stringify({ type: "response.created", response: { id: "resp_1" } })),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.metadata",
                headers: { "x-codex-turn-state": "sticky-state-abc" },
              }),
            ),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.output_item.done",
                item: {
                  id: "msg_srv_1",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  phase: "commentary",
                  content: [{ type: "output_text", text: "Checking files.", annotations: [] }],
                },
              }),
            ),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.output_item.done",
                item: {
                  id: "fc_srv_1",
                  type: "function_call",
                  call_id: "call_1",
                  name: "Bash",
                  arguments: '{"command": "ls"}',
                  status: "completed",
                },
              }),
            ),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.completed",
                response: { id: "resp_1", status: "completed" },
              }),
            ),
            false,
          );
        } else if (callNum === 2) {
          ws.emit(
            "message",
            Buffer.from(JSON.stringify({ type: "response.created", response: { id: "resp_2" } })),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.output_item.done",
                item: {
                  id: "msg_srv_2",
                  type: "message",
                  role: "assistant",
                  status: "completed",
                  phase: "final_answer",
                  content: [{ type: "output_text", text: "Done." }],
                },
              }),
            ),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.completed",
                response: { id: "resp_2", status: "completed" },
              }),
            ),
            false,
          );
        } else if (callNum === 3) {
          ws.emit(
            "message",
            Buffer.from(JSON.stringify({ type: "response.created", response: { id: "resp_3" } })),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.completed",
                response: { id: "resp_3", status: "completed" },
              }),
            ),
            false,
          );
        }
      });
    });

    const ctxTurn1 = makeCtx({ turnId: "turn-1" });
    const round1Messages: Message[] = [
      { role: "system", content: [{ type: "text", text: "sys" }] },
      { role: "user", content: [{ type: "text", text: "list files" }] },
    ];
    const body1 = translateRequestCodex(ctxTurn1, round1Messages, []);
    for await (const _ of streamWs(ctxTurn1, body1)) {
    }

    expect(ws.sentFrames).toHaveLength(1);
    expect(ws.sentFrames[0]?.previous_response_id).toBeUndefined();
    expect(
      (ws.sentFrames[0]?.client_metadata as Record<string, string>)["x-codex-turn-state"],
    ).toBeUndefined();

    // Round 2 in the same turn (after tool call): sends previous_response_id + only the tool result,
    // and echoes x-codex-turn-state captured in round 1.
    const round2Messages: Message[] = [
      ...round1Messages,
      {
        role: "assistant",
        content: [
          { type: "text", text: "Checking files." },
          { type: "tool_use", id: "call_1", name: "Bash", input: { command: "ls" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "call_1", content: "README.md" }],
      },
    ];
    const body2 = translateRequestCodex(ctxTurn1, round2Messages, []);
    for await (const _ of streamWs(ctxTurn1, body2)) {
    }

    expect(ws.sentFrames).toHaveLength(2);
    expect(ws.sentFrames[1]?.previous_response_id).toBe("resp_1");
    expect(ws.sentFrames[1]?.input).toEqual([
      { type: "function_call_output", call_id: "call_1", output: "README.md" },
    ]);
    expect(
      (ws.sentFrames[1]?.client_metadata as Record<string, string>)["x-codex-turn-state"],
    ).toBe("sticky-state-abc");

    // Turn 2 (new user turnId): chains previous_response_id from resp_2, but clears x-codex-turn-state.
    const ctxTurn2 = makeCtx({ turnId: "turn-2" });
    const turn2Messages: Message[] = [
      ...round2Messages,
      {
        role: "assistant",
        content: [{ type: "text", text: "Done." }],
      },
      {
        role: "user",
        content: [{ type: "text", text: "thanks" }],
      },
    ];
    const body3 = translateRequestCodex(ctxTurn2, turn2Messages, []);
    for await (const _ of streamWs(ctxTurn2, body3)) {
    }

    expect(ws.sentFrames).toHaveLength(3);
    expect(ws.sentFrames[2]?.previous_response_id).toBe("resp_2");
    expect(ws.sentFrames[2]?.input).toEqual([
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "thanks" }],
        id: expect.stringMatching(/^msg_/),
      },
    ]);
    expect(
      (ws.sentFrames[2]?.client_metadata as Record<string, string>)["x-codex-turn-state"],
    ).toBeUndefined();
  });

  it("falls back to full input when non-input properties change or history is compacted", () => {
    const baseRequest: Record<string, unknown> = {
      model: "gpt-6.1-terra",
      parallel_tool_calls: false,
      reasoning: { effort: "high", summary: "auto", context: "all_turns" },
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      prompt_cache_key: "sess-1",
      text: { verbosity: "low" },
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }],
    };
    const lastResponse = {
      responseId: "resp_1",
      itemsAdded: [
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "hello" }],
        },
      ],
    };

    const validNext: Record<string, unknown> = {
      ...baseRequest,
      input: [
        ...(baseRequest.input as unknown[]),
        ...lastResponse.itemsAdded,
        { type: "message", role: "user", content: [{ type: "input_text", text: "next" }] },
      ],
    };
    expect(prepareWsContinuation(validNext, baseRequest, lastResponse)).toEqual({
      previousResponseId: "resp_1",
      input: [{ type: "message", role: "user", content: [{ type: "input_text", text: "next" }] }],
    });

    // Model changed -> full resend
    expect(
      prepareWsContinuation({ ...validNext, model: "gpt-6-astra" }, baseRequest, lastResponse),
    ).toBeNull();

    // Tools changed -> full resend
    expect(
      prepareWsContinuation(
        { ...validNext, tools: [{ type: "function", name: "Bash" }] },
        baseRequest,
        lastResponse,
      ),
    ).toBeNull();

    // Compaction shortened history -> full resend
    const compacted: Record<string, unknown> = {
      ...baseRequest,
      input: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "summary" }] },
      ],
    };
    expect(prepareWsContinuation(compacted, baseRequest, lastResponse)).toBeNull();
  });

  it("maps previous_response_not_found to a retryable error so the next attempt resends in full", () => {
    let capturedError: Error | null = null;
    const router = buildWsFrameRouter({
      queue: [],
      drain: () => {},
      setSawTerminal: () => {},
      setClosed: () => {},
      setError: (err) => {
        capturedError = err;
      },
      session: {} as never,
      prewarmIds: new Set(),
    });

    router(
      Buffer.from(
        JSON.stringify({
          type: "error",
          status: 400,
          error: {
            code: "previous_response_not_found",
            message: "Previous response was not found.",
          },
        }),
      ),
    );

    expect(capturedError).toBeInstanceOf(CodexWsPreviousResponseNotFoundError);
    const decision = config.recoverableError?.(capturedError, makeCtx(), 1);
    expect(decision).toEqual({
      kind: "retry",
      delayMs: 0,
      reason: "Previous response was not found. Retrying the full request.",
    });
  });

  it("keeps turnState write-once per turn and clears on turn or account change", () => {
    setTurnState("s1", "turn-a", "first-token", "acc-1");
    setTurnState("s1", "turn-a", "second-token", "acc-1");
    expect(getTurnState("s1", "turn-a", "acc-1")).toBe("first-token");

    // Different turn clears the prior token
    expect(getTurnState("s1", "turn-b", "acc-1")).toBeUndefined();

    setTurnState("s1", "turn-b", "token-b", "acc-1");
    expect(getTurnState("s1", "turn-b", "acc-1")).toBe("token-b");

    // Different account clears the prior token
    expect(getTurnState("s1", "turn-b", "acc-2")).toBeUndefined();
  });

  it("cancels an active WebSocket response with response.interrupt and preserves the socket when accepted", async () => {
    const sessionId = "sess-ws-cont";
    const { ws, sock } = makeReusableSocket(sessionId);
    const key = `${sessionId}::main`;
    getSocketPoolForTest().set(key, sock);

    const controller = new AbortController();

    ws.on("outbound", (frame: Record<string, unknown>) => {
      if (frame.type === "response.create") {
        queueMicrotask(() => {
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({ type: "response.created", response: { id: "resp_cancel_1" } }),
            ),
            false,
          );
          // Abort once response.created has arrived
          controller.abort();
        });
      } else if (frame.type === "response.interrupt") {
        queueMicrotask(() => {
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.interrupt.accepted",
                response_id: "resp_cancel_1",
              }),
            ),
            false,
          );
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.incomplete",
                response: {
                  id: "resp_cancel_1",
                  status: "incomplete",
                  incomplete_details: { reason: "interrupted" },
                },
              }),
            ),
            false,
          );
        });
      }
    });

    const ctx = makeCtx({ sessionId, abortSignal: controller.signal });
    const body = translateRequestCodex(
      ctx,
      [{ role: "user", content: [{ type: "text", text: "cancel me" }] }],
      [],
    );

    for await (const _ of streamWs(ctx, body)) {
    }

    expect(ws.sentFrames).toHaveLength(2);
    expect(ws.sentFrames[1]).toEqual(buildWsInterruptFrame("resp_cancel_1"));
    expect(ws.closed).toBe(false);
    expect(getSocketPoolForTest().get(key)).toBe(sock);
  });

  it("disposes the socket when response.interrupt is rejected", async () => {
    const sessionId = "sess-ws-cont";
    const { ws, sock } = makeReusableSocket(sessionId);
    const key = `${sessionId}::main`;
    getSocketPoolForTest().set(key, sock);

    const controller = new AbortController();

    ws.on("outbound", (frame: Record<string, unknown>) => {
      if (frame.type === "response.create") {
        queueMicrotask(() => {
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({ type: "response.created", response: { id: "resp_reject_1" } }),
            ),
            false,
          );
          controller.abort();
        });
      } else if (frame.type === "response.interrupt") {
        queueMicrotask(() => {
          ws.emit(
            "message",
            Buffer.from(
              JSON.stringify({
                type: "response.interrupt.failed",
                response_id: "resp_reject_1",
              }),
            ),
            false,
          );
        });
      }
    });

    const ctx = makeCtx({ sessionId, abortSignal: controller.signal });
    const body = translateRequestCodex(
      ctx,
      [{ role: "user", content: [{ type: "text", text: "cancel me" }] }],
      [],
    );

    for await (const _ of streamWs(ctx, body)) {
    }

    expect(ws.closed).toBe(true);
    expect(getSocketPoolForTest().get(key)).toBeUndefined();
  });
});
