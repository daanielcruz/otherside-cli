import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { buildProvider } from "@/engine/contract/build.ts";
import { providerContentIdleTimeoutMs } from "@/engine/contract/provider-fields.ts";
import { config } from "@/engine/providers/antigravity/config.ts";
import type { StreamFn } from "@/engine/transport/_infra/classify/types.ts";
import { getContentIdleTimeoutMs } from "@/kernel/std/stream/content-idle-timeout.ts";
import { byteSilenceLimitMs } from "@/kernel/std/stream/idle-timeout.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const CONTENT_ENV = "OTHERSIDE_CONTENT_IDLE_TIMEOUT_MS";
const BYTE_ENV = "OTHERSIDE_STREAM_IDLE_TIMEOUT_MS";

const ctx = {
  provider: "antigravity",
  model: "gemini-4-carbon",
  sessionId: "liveness-test",
} as unknown as RequestContext;

interface TimedFrame {
  afterMs: number;
  response: Record<string, unknown>;
}

function sseStream(frames: TimedFrame[]): StreamFn {
  return async function* geminiSse(): AsyncIterable<Uint8Array> {
    for (const frame of frames) {
      await new Promise((resolve) => setTimeout(resolve, frame.afterMs));
      yield Buffer.from(`data: ${JSON.stringify({ response: frame.response })}\n\n`, "utf8");
    }
  };
}

function usageOnly(candidatesTokenCount: number): Record<string, unknown> {
  return {
    usageMetadata: { promptTokenCount: 48_000, candidatesTokenCount, totalTokenCount: 48_000 },
  };
}

// A Gemini sub-agent turn: thought summaries are not requested, the
// model works while the stream carries only usage frames and empty candidates,
// and the reply's last sentence is held until the whole function call exists.
const HELD_TEXT_BEFORE_TOOL_CALL: TimedFrame[] = [
  {
    afterMs: 0,
    response: {
      candidates: [{ content: { role: "model", parts: [{ text: "I'll update the file." }] } }],
      ...usageOnly(6),
    },
  },
  { afterMs: 40, response: usageOnly(6) },
  { afterMs: 40, response: usageOnly(6) },
  {
    afterMs: 40,
    response: { candidates: [{ content: { role: "model", parts: [{ text: "" }] } }] },
  },
  { afterMs: 40, response: usageOnly(6) },
  { afterMs: 40, response: usageOnly(6) },
  { afterMs: 40, response: usageOnly(6) },
  {
    afterMs: 40,
    response: {
      candidates: [
        {
          content: {
            role: "model",
            parts: [
              { text: " Writing it now." },
              {
                functionCall: { id: "call-1", name: "write_file", args: { path: "a.ts" } },
                thoughtSignature: "sig-gemini",
              },
            ],
          },
          finishReason: "STOP",
        },
      ],
      usageMetadata: {
        promptTokenCount: 48_000,
        cachedContentTokenCount: 40_000,
        candidatesTokenCount: 900,
        totalTokenCount: 48_900,
      },
    },
  },
];

async function collect(events: AsyncIterable<ProviderEvent>): Promise<{
  events: ProviderEvent[];
  error: unknown;
}> {
  const seen: ProviderEvent[] = [];
  try {
    for await (const event of events) seen.push(event);
    return { events: seen, error: null };
  } catch (error) {
    return { events: seen, error };
  }
}

describe("antigravity stream liveness", () => {
  const previousContent = process.env[CONTENT_ENV];
  const previousByte = process.env[BYTE_ENV];

  beforeEach(() => {
    delete process.env[CONTENT_ENV];
    delete process.env[BYTE_ENV];
  });

  afterEach(() => {
    if (previousContent === undefined) delete process.env[CONTENT_ENV];
    else process.env[CONTENT_ENV] = previousContent;
    if (previousByte === undefined) delete process.env[BYTE_ENV];
    else process.env[BYTE_ENV] = previousByte;
  });

  it("keeps a turn alive while parsed frames carry no event of their own", async () => {
    // Six silent frames span ~240ms against a 100ms content deadline.
    process.env[CONTENT_ENV] = "100";
    const provider = buildProvider({ ...config, stream: sseStream(HELD_TEXT_BEFORE_TOOL_CALL) });

    const { events, error } = await collect(provider.startStreamAttempt(ctx, {}).events);

    expect(error).toBeNull();
    expect(events.map((event) => event.kind)).toEqual([
      "message_start",
      "text_delta",
      "text_delta",
      "thinking_signature",
      "tool_call_start",
      "tool_call_complete",
      "usage",
      "message_stop",
    ]);
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
  });

  it("lets a large request's first frame arrive after the content deadline while it uploads", async () => {
    // 100ms deadlines; a 96 KiB body earns three upload seconds before the first frame.
    process.env[CONTENT_ENV] = "100";
    process.env[BYTE_ENV] = "100";
    const [firstFrame, ...laterFrames] = HELD_TEXT_BEFORE_TOOL_CALL;
    if (!firstFrame) throw new Error("fixture needs a first frame");
    const provider = buildProvider({
      ...config,
      stream: sseStream([{ ...firstFrame, afterMs: 300 }, ...laterFrames]),
    });
    const largeBody = { audio: "A".repeat(96 * 1024) };

    const { events, error } = await collect(provider.startStreamAttempt(ctx, largeBody).events);

    expect(error).toBeNull();
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
  });

  it("never lets the content deadline fire ahead of the byte deadline", () => {
    expect(getContentIdleTimeoutMs(providerContentIdleTimeoutMs(config, ctx))).toBe(
      byteSilenceLimitMs(),
    );
  });
});
