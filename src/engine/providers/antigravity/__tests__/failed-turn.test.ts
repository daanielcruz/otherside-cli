import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProvider } from "@/engine/contract/build.ts";
import {
  _resetWithheldRefusalsForTests,
  WITHHELD_REFUSAL_TEXT,
} from "@/engine/contract/defaults/withheld-refusals.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import { rejectStatus } from "@/engine/providers/antigravity/stream.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { turnEvents, turnHost } from "@/engine/queue/runtime/__tests__/turn-fixture.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_BUDGET_MS,
  STARTED_REPLY_MAX_ATTEMPTS,
  STREAM_SILENCE_MIN_ATTEMPTS,
  streamWithRetry,
} from "@/engine/transport/_infra/classify/retry.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import type { Http1Response } from "@/engine/transport/http1-socket.ts";
import { DEFAULT_BYTE_SILENCE_LIMIT_MS } from "@/kernel/std/stream/idle-timeout.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { RequestRetryExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { AgentEvent, ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

registerAllProviders();

const MODEL = "gemini-4-carbon";
const CONTENT_ENV = "OTHERSIDE_CONTENT_IDLE_TIMEOUT_MS";
const BYTE_ENV = "OTHERSIDE_STREAM_IDLE_TIMEOUT_MS";
const FAST_SILENCE_MS = "40";

/** What the service answers to one request. */
type Reply =
  | { status: number; body: string }
  | { frames: string[] }
  | { frames: string[]; thenSilent: true };

interface ServiceDouble {
  provider: Provider;
  requests: () => number;
}

function sseFrame(response: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ response })}\n\n`;
}

async function* chunks(frames: readonly string[]): AsyncIterable<Uint8Array> {
  for (const frame of frames) yield Buffer.from(frame, "utf8");
}

async function* silentAfter(
  frames: readonly string[],
  signal: AbortSignal,
): AsyncIterable<Uint8Array> {
  yield* chunks(frames);
  // Each attempt spends the whole production deadline before the guard gives up.
  setSystemTime(new Date(Date.now() + DEFAULT_BYTE_SILENCE_LIMIT_MS));
  await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
}

/** The answer to every request: one reply each time, or the reply for the nth request. */
type Script = Reply | ((request: number) => Reply);

/** The provider as shipped, with only the network replaced by a service that answers by `script`. */
function serviceAnswering(script: Script): ServiceDouble {
  let requests = 0;
  const stream: StreamFn = async function* fakeTransport(_ctx, _body, signal) {
    requests += 1;
    const reply = typeof script === "function" ? script(requests) : script;
    const response: Http1Response =
      "status" in reply
        ? { status: reply.status, headers: new Map(), body: chunks([reply.body]) }
        : {
            status: 200,
            headers: new Map(),
            body: "thenSilent" in reply ? silentAfter(reply.frames, signal) : chunks(reply.frames),
          };
    await rejectStatus(response);
    yield* response.body;
  };
  return { provider: buildProvider({ ...config, stream }), requests: () => requests };
}

function requestContext(sessionId: string): RequestContext {
  return {
    provider: "antigravity",
    model: MODEL,
    effort: "medium",
    permissionMode: "default",
    sessionId,
    cwd: "/workspace",
  } as RequestContext;
}

// Retry waits pass instantly on a virtual clock, so a bound in seconds is read
// from the clock rather than waited out; every other timer runs for real.
const realSetTimeout = globalThis.setTimeout;
let pendingRetryWaitMs: number | null = null;

function skipRetryWaits(): void {
  globalThis.setTimeout = ((handler: () => void, ms?: number, ...rest: unknown[]) => {
    if (pendingRetryWaitMs !== null && ms === pendingRetryWaitMs) {
      pendingRetryWaitMs = null;
      setSystemTime(new Date(Date.now() + ms));
      return realSetTimeout(handler, 0, ...rest);
    }
    return realSetTimeout(handler, ms, ...rest);
  }) as typeof setTimeout;
}

interface RequestOutcome {
  requests: number;
  elapsedMs: number;
  retries: Extract<ProviderEvent, { kind: "retry_status" }>[];
  /** What the user is shown: an error row, the quota surface, or the turn's thrown failure. */
  shown: string[];
  events: ProviderEvent[];
}

async function sendUntilSettled(script: Script, sessionId: string): Promise<RequestOutcome> {
  const service = serviceAnswering(script);
  const startedAt = Date.now();
  const events: ProviderEvent[] = [];
  const shown: string[] = [];
  try {
    for await (const event of streamWithRetry(
      requestContext(sessionId),
      service.provider,
      () => ({}),
    )) {
      events.push(event);
      if (event.kind === "retry_status") pendingRetryWaitMs = event.delayMs;
      if (event.kind === "error") shown.push(event.error);
      if (event.kind === "quota_exhausted") shown.push(event.message);
    }
  } catch (error) {
    if (!(error instanceof RequestRetryExhaustedError)) throw error;
    shown.push(error.message);
  }
  return {
    requests: service.requests(),
    elapsedMs: Date.now() - startedAt,
    retries: events.filter(
      (event): event is Extract<ProviderEvent, { kind: "retry_status" }> =>
        event.kind === "retry_status",
    ),
    shown,
    events,
  };
}

function cloudError(
  status: number,
  message: string,
  reason: string | null,
  retryDelay: string | null,
): string {
  const details = [
    ...(reason === null
      ? []
      : [
          {
            "@type": "type.googleapis.com/google.rpc.ErrorInfo",
            reason,
            domain: "cloudcode-pa.googleapis.com",
            metadata: { uiMessage: "true" },
          },
        ]),
    ...(retryDelay === null
      ? []
      : [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay }]),
  ];
  return JSON.stringify({ error: { code: status, message, status: "FAILED", details } });
}

/** How a request the service fails the same way every time settles. */
type Settles = "at_once" | "after_bounded_retries";

const ERROR_INFO_REASONS: readonly (readonly [string | null, Settles | "by_status"])[] = [
  ["QUOTA_EXHAUSTED", "at_once"],
  ["RATE_LIMIT_EXCEEDED", "after_bounded_retries"],
  ["MODEL_CAPACITY_EXHAUSTED", "after_bounded_retries"],
  ["INSUFFICIENT_G1_CREDITS_BALANCE", "at_once"],
  ["VALIDATION_REQUIRED", "at_once"],
  ["TOS_VIOLATION", "at_once"],
  ["SERVICE_DISABLED", "at_once"],
  ["A_REASON_NEVER_SEEN", "by_status"],
  [null, "by_status"],
];

/** Without a reason the client knows, a throttle or server failure is retried and a client error is not. */
const SETTLES_BY_STATUS: Readonly<Record<number, Settles>> = {
  400: "at_once",
  403: "at_once",
  429: "after_bounded_retries",
  500: "after_bounded_retries",
  503: "after_bounded_retries",
};

const HTTP_CASES = [400, 403, 429, 500, 503].flatMap((status) =>
  ERROR_INFO_REASONS.flatMap(([reason, settles]) =>
    [null, "5s"].map((retryDelay) => ({
      status,
      reason,
      retryDelay,
      settles: settles === "by_status" ? (SETTLES_BY_STATUS[status] ?? "at_once") : settles,
    })),
  ),
);

const THOUGHT_FRAME = sseFrame({
  candidates: [{ content: { role: "model", parts: [{ text: "Working it out.", thought: true }] } }],
});
/** Thinking, then the body ends cleanly with no finish reason. */
const THOUGHT_THEN_CLOSED: Reply = { frames: [THOUGHT_FRAME] };
const THOUGHT_THEN_SERVER_ERROR: Reply = {
  frames: [
    THOUGHT_FRAME,
    `${JSON.stringify({ error: { code: 500, status: "INTERNAL", message: "Internal error encountered." } })}\n\n`,
  ],
};
const FINISHED_REPLY: Reply = {
  frames: [
    sseFrame({
      candidates: [
        { content: { role: "model", parts: [{ text: "Done." }] }, finishReason: "STOP" },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
    }),
  ],
};
const CLOSED_CAUSE = `server (antigravity/${MODEL}): stream closed before finishReason`;
const CUT_OFF_THREE_TIMES = `The reply was cut off 3 times after it had started, each time the same way (${CLOSED_CAUSE}). It was not sent again; send a message to try again.`;

function notices(events: readonly ProviderEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "turn_notice" ? [event.text] : []));
}

describe("a failed request on gemini-4-carbon, failing the same way on every attempt", () => {
  const previousContent = process.env[CONTENT_ENV];
  const previousByte = process.env[BYTE_ENV];

  beforeEach(() => {
    pendingRetryWaitMs = null;
    skipRetryWaits();
    delete process.env[CONTENT_ENV];
    delete process.env[BYTE_ENV];
  });

  afterEach(() => {
    globalThis.setTimeout = realSetTimeout;
    setSystemTime();
    clearProviderCooldowns();
    if (previousContent === undefined) delete process.env[CONTENT_ENV];
    else process.env[CONTENT_ENV] = previousContent;
    if (previousByte === undefined) delete process.env[BYTE_ENV];
    else process.env[BYTE_ENV] = previousByte;
  });

  it.each(
    HTTP_CASES,
  )("HTTP $status with ErrorInfo $reason and RetryInfo $retryDelay settles $settles with one visible error", async ({
    status,
    reason,
    retryDelay,
    settles,
  }) => {
    const message = `Fixture service message for ${status}`;
    const outcome = await sendUntilSettled(
      { status, body: cloudError(status, message, reason, retryDelay) },
      `http-${status}-${reason}-${retryDelay}`,
    );

    expect(outcome.shown).toHaveLength(1);
    expect(outcome.shown[0]).toContain(message);
    expect(outcome.shown[0]).not.toMatch(/\btrue\b/);
    if (settles === "at_once") {
      expect(outcome.requests).toBe(1);
      expect(outcome.retries).toEqual([]);
      return;
    }
    expect(outcome.requests).toBeGreaterThan(1);
    expect(outcome.requests).toBeLessThanOrEqual(DEFAULT_MAX_ATTEMPTS);
    expect(outcome.elapsedMs).toBeLessThanOrEqual(DEFAULT_RETRY_BUDGET_MS);
    expect(outcome.retries.map((retry) => retry.attempt)).toEqual(
      Array.from({ length: outcome.requests - 1 }, (_, index) => index + 1),
    );
    expect(outcome.retries.every((retry) => retry.maxAttempts === DEFAULT_MAX_ATTEMPTS)).toBe(true);
  });

  it("does not retry a capacity failure whose named wait outlasts its 30 s window", async () => {
    const outcome = await sendUntilSettled(
      {
        status: 503,
        body: cloudError(503, "No capacity", "MODEL_CAPACITY_EXHAUSTED", "45s"),
      },
      "capacity-long-wait",
    );
    expect(outcome.requests).toBe(1);
    expect(outcome.shown).toHaveLength(1);
  });

  it.each([
    [400, 1],
    [503, "bounded"],
  ] as const)("ends a bare %d error object written into the stream", async (code, requests) => {
    const outcome = await sendUntilSettled(
      { frames: [`${cloudError(code, "Fixture in-stream error", null, null)}\n\n`] },
      `bare-${code}`,
    );
    expect(outcome.shown).toHaveLength(1);
    expect(outcome.shown[0]).toContain("Fixture in-stream error");
    if (requests === 1) expect(outcome.requests).toBe(1);
    else expect(outcome.requests).toBeLessThanOrEqual(DEFAULT_MAX_ATTEMPTS);
    expect(outcome.elapsedMs).toBeLessThanOrEqual(DEFAULT_RETRY_BUDGET_MS);
  });

  it("ends a reply that thinks and is cut the same way forever after three requests", async () => {
    const outcome = await sendUntilSettled(THOUGHT_THEN_CLOSED, "thought-then-cut-forever");

    expect(outcome.requests).toBe(STARTED_REPLY_MAX_ATTEMPTS);
    expect(outcome.retries.map(({ attempt, maxAttempts }) => `${attempt}/${maxAttempts}`)).toEqual([
      "1/3",
      "2/3",
    ]);
    expect(notices(outcome.events)).toEqual([
      `The reply was cut off after it had started (${CLOSED_CAUSE}). Its partial output was discarded and it is being sent again (resend 1 of 2).`,
      `The reply was cut off after it had started (${CLOSED_CAUSE}). Its partial output was discarded and it is being sent again (resend 2 of 2).`,
    ]);
    expect(outcome.shown).toEqual([CUT_OFF_THREE_TIMES]);
    const error = outcome.events.find((event) => event.kind === "error");
    expect(error).toMatchObject({
      meta: { title: "Reply cut off", retryable: false, providerContext: { failure: "rejected" } },
    });
    // Every partial reply is discarded, the last one included, before the error.
    expect(outcome.events.filter((event) => event.kind === "stream_reset")).toHaveLength(
      STARTED_REPLY_MAX_ATTEMPTS,
    );
  });

  it("completes a reply cut once after it had started, with no error", async () => {
    const outcome = await sendUntilSettled(
      (request) => (request === 1 ? THOUGHT_THEN_CLOSED : FINISHED_REPLY),
      "thought-cut-once",
    );
    expect(outcome.requests).toBe(2);
    expect(outcome.shown).toEqual([]);
    expect(outcome.events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  it("starts the count over when a reply that had started fails another way", async () => {
    const outcome = await sendUntilSettled(
      (request) => (request <= 2 ? THOUGHT_THEN_CLOSED : THOUGHT_THEN_SERVER_ERROR),
      "thought-cut-then-other-failure",
    );
    expect(outcome.requests).toBe(5);
    expect(outcome.retries.map(({ attempt, maxAttempts }) => `${attempt}/${maxAttempts}`)).toEqual([
      "1/3",
      "2/3",
      "3/5",
      "4/5",
    ]);
    expect(outcome.shown).toEqual([
      "The reply was cut off 3 times after it had started, each time the same way (server (antigravity/gemini-4-carbon): Internal error encountered.). It was not sent again; send a message to try again.",
    ]);
  });

  it.each([
    ["before any byte", []],
    [
      "after its first frame",
      [sseFrame({ candidates: [{ content: { role: "model", parts: [] } }] })],
    ],
  ])("gives a stream that stays open and silent %s three attempts at the full deadline", async (_label, frames) => {
    process.env[CONTENT_ENV] = FAST_SILENCE_MS;
    process.env[BYTE_ENV] = FAST_SILENCE_MS;
    const outcome = await sendUntilSettled(
      { frames: [...frames], thenSilent: true },
      `silent-${frames.length}`,
    );
    expect(outcome.requests).toBe(STREAM_SILENCE_MIN_ATTEMPTS);
    expect(outcome.retries.map((retry) => retry.maxAttempts)).toEqual([
      STREAM_SILENCE_MIN_ATTEMPTS,
      STREAM_SILENCE_MIN_ATTEMPTS,
    ]);
    expect(outcome.shown).toHaveLength(1);
    expect(outcome.shown[0]).toContain("stream idle");
  });

  it("drops a rejected thought signature once, then shows the same rejection", async () => {
    const outcome = await sendUntilSettled(
      {
        status: 400,
        body: JSON.stringify({
          error: { code: 400, status: "INVALID_ARGUMENT", message: "Invalid thought signature" },
        }),
      },
      "thought-signature-forever",
    );
    expect(outcome.requests).toBe(2);
    expect(outcome.retries).toHaveLength(1);
    expect(outcome.shown).toHaveLength(1);
    expect(outcome.shown[0]).toContain("Invalid thought signature");
  });
});

const NAMED_BLOCK_REASONS = ["SAFETY", "OTHER", "BLOCKLIST", "PROHIBITED_CONTENT", "IMAGE_SAFETY"];
const UNNAMED_BLOCK_REASONS = ["BLOCK_REASON_UNSPECIFIED", "BLOCKED_REASON_UNSPECIFIED"];
const BLOCKING_FINISH_REASONS = [
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "SPII",
  "RECITATION",
  "MODEL_ARMOR",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
];
const UNCONFIRMED_FINISH_REASONS = ["OTHER", "IMAGE_OTHER", "A_REASON_NEVER_SEEN"];
const BLOCK_MESSAGE = "Fixture block message the user reads.";

interface TurnCase {
  name: string;
  frames: string[];
  requests: number;
  error: string;
  refusal?: true;
}

const TURN_CASES: TurnCase[] = [
  ...NAMED_BLOCK_REASONS.map((blockReason) => ({
    name: `prompt blocked for ${blockReason}`,
    frames: [sseFrame({ promptFeedback: { blockReason, blockReasonMessage: BLOCK_MESSAGE } })],
    requests: 1,
    error: BLOCK_MESSAGE,
    refusal: true as const,
  })),
  ...UNNAMED_BLOCK_REASONS.flatMap((blockReason) => [
    {
      name: `prompt blocked for ${blockReason} with a message`,
      frames: [sseFrame({ promptFeedback: { blockReason, blockReasonMessage: BLOCK_MESSAGE } })],
      requests: 1,
      error: BLOCK_MESSAGE,
      refusal: true as const,
    },
    {
      name: `prompt blocked for ${blockReason} without a message`,
      frames: [sseFrame({ promptFeedback: { blockReason } })],
      requests: 1,
      error: `The service blocked this request (${blockReason}).`,
      refusal: true as const,
    },
  ]),
  ...UNNAMED_BLOCK_REASONS.map((blockReason) => ({
    name: `reply that thought, was flagged ${blockReason} and never finished`,
    frames: [
      sseFrame({
        candidates: [{ content: { role: "model", parts: [{ text: "Planning.", thought: true }] } }],
      }),
      sseFrame({ promptFeedback: { blockReason, blockReasonMessage: BLOCK_MESSAGE } }),
    ],
    requests: 1,
    error: BLOCK_MESSAGE,
    refusal: true as const,
  })),
  ...BLOCKING_FINISH_REASONS.map((finishReason) => ({
    name: `reply finished for ${finishReason}`,
    frames: [sseFrame({ candidates: [{ finishReason, finishMessage: BLOCK_MESSAGE }] })],
    requests: 1,
    error: BLOCK_MESSAGE,
    refusal: true as const,
  })),
  ...UNCONFIRMED_FINISH_REASONS.map((finishReason) => ({
    name: `empty reply finished for ${finishReason}`,
    frames: [sseFrame({ candidates: [{ content: { role: "model", parts: [] }, finishReason }] })],
    requests: 2,
    error: `The service ended the reply without any output (finish reason ${finishReason}).`,
  })),
  {
    name: "empty reply with no finish reason",
    frames: [sseFrame({ candidates: [{ content: { role: "model", parts: [] } }] })],
    requests: 2,
    error: "The service ended the reply without any output.",
  },
  {
    name: "body with no frame at all",
    frames: [],
    requests: 2,
    error: "The service ended the reply without any output.",
  },
  {
    name: "reply that thinks and is cut the same way every time",
    frames: THOUGHT_THEN_CLOSED.frames,
    requests: STARTED_REPLY_MAX_ATTEMPTS,
    error: CUT_OFF_THREE_TIMES,
  },
  {
    name: "function call the service could not read",
    frames: [sseFrame({ candidates: [{ finishReason: "MALFORMED_FUNCTION_CALL" }] })],
    requests: 2,
    error: "The model's tool call could not be parsed (retry also failed).",
  },
];

describe("a turn on gemini-4-carbon whose every reply fails the same way", () => {
  let root: string;
  let previousConfigDir: string | undefined;
  const shipped = providers.get("antigravity");

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "carbon-failed-turn-"));
    previousConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
    _resetWithheldRefusalsForTests();
  });

  afterEach(() => {
    providers.register(shipped);
    emitQueue._resetForTests();
    _resetWithheldRefusalsForTests();
    if (previousConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
    else process.env.OTHERSIDE_CONFIG_DIR = previousConfigDir;
    removeScratch(root);
  });

  async function runFailingTurn(testCase: TurnCase): Promise<{
    events: AgentEvent[];
    requests: number;
    provider: Provider;
  }> {
    const service = serviceAnswering({ frames: testCase.frames });
    providers.register(service.provider);
    const host = turnHost(`carbon-${testCase.name}`, { cwd: root });
    const route = {
      provider: "antigravity",
      model: MODEL,
      effort: "medium",
      permissionMode: "default",
      ultracode: false,
    };
    host.deps.broker = { read: () => route, dispatch: () => {} } as never;
    host.deps.config = {
      defaultProvider: route.provider,
      defaultModel: route.model,
      memoryRecall: false,
    } as never;
    const events = await turnEvents(host, "A request the service fails");
    return { events, requests: service.requests(), provider: service.provider };
  }

  it.each(
    TURN_CASES,
  )("$name: ends after $requests request(s) with one visible error", async (testCase) => {
    const { events, requests } = await runFailingTurn(testCase);

    expect(requests).toBe(testCase.requests);
    const errors = events.filter(
      (event): event is Extract<AgentEvent, { kind: "error" }> => event.kind === "error",
    );
    expect(errors.map((event) => event.error)).toEqual([testCase.error]);
    if (testCase.refusal) {
      expect(errors[0]?.meta).toMatchObject({ title: "Request refused", retryable: false });
    }
    expect(events.at(-1)?.kind).not.toBe("retry_status");
  });

  it("never hands the block message to the model, only a plain failure", async () => {
    const blocked = TURN_CASES.find(
      (testCase) =>
        testCase.name === "prompt blocked for BLOCKED_REASON_UNSPECIFIED with a message",
    );
    if (blocked === undefined) throw new Error("fixture needs the unnamed block case");
    const { provider } = await runFailingTurn(blocked);

    const next = JSON.stringify(
      provider.translateRequest(
        requestContext("carbon-after-block"),
        [
          { role: "user", content: [{ type: "text", text: "A request the service fails" }] },
          { role: "assistant", content: [{ type: "text", text: `It said: ${BLOCK_MESSAGE}` }] },
          { role: "user", content: [{ type: "text", text: "Another request" }] },
        ],
        [],
      ),
    );
    expect(next).not.toContain(BLOCK_MESSAGE);
    expect(next).toContain(WITHHELD_REFUSAL_TEXT);
  });
});
