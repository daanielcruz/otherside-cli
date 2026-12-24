import { describe, expect, it } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import { translateResponseAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { PARSED_FRAME, type TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";

// The whole body of a reply the service refused at the prompt: one frame with a
// notice in place of model output, no finish reason, no usage, and then a clean
// end of the chunked body. Captured on gemini-3.8-flash; the service answered
// every resend of the same request with these exact bytes.
const PROMPT_REFUSED_BODY =
  'data: {"response": {"candidates": [{"content": {"parts": [{"text": "The prompt could not be submitted. The prompt contains sensitive words that violate Google\'s [Generative AI Prohibited Use policy](https://policies.google.com/terms/generative-ai/use-policy). Try rephrasing the prompt. If you think this was an error, [send feedback](https://ai.google.dev/gemini-api/docs/troubleshooting)."}]}}]}}\r\n\r\n';

const NOTICE_TEXT =
  "The prompt could not be submitted. The prompt contains sensitive words that violate Google's [Generative AI Prohibited Use policy](https://policies.google.com/terms/generative-ai/use-policy). Try rephrasing the prompt. If you think this was an error, [send feedback](https://ai.google.dev/gemini-api/docs/troubleshooting).";

async function* body(...chunks: string[]): AsyncIterable<Uint8Array> {
  for (const chunk of chunks) yield Buffer.from(chunk, "utf8");
}

function frame(response: Record<string, unknown>): string {
  return `data: ${JSON.stringify({ response })}\n\n`;
}

function visible(events: TranslatedEvent[]): TranslatedEvent[] {
  return events.filter((event) => event !== PARSED_FRAME);
}

describe("a reply body that ends without a finish reason", () => {
  it("delivers an explicit submission notice as a refusal instead of a retryable error", async () => {
    const events = visible(
      await Array.fromAsync(translateResponseAntigravity(body(PROMPT_REFUSED_BODY))),
    );
    expect(events).toEqual([
      { kind: "message_start" },
      { kind: "text_delta", text: NOTICE_TEXT },
      { kind: "message_stop", stop_reason: "refusal", refusal: NOTICE_TEXT },
    ]);
  });

  it("rejects a partial reply even when the last frame carries usage", async () => {
    const usageMetadata = { promptTokenCount: 120, candidatesTokenCount: 4, totalTokenCount: 124 };
    await expect(
      Array.fromAsync(
        translateResponseAntigravity(
          body(
            frame({ candidates: [{ content: { parts: [{ text: "Part one" }] } }], usageMetadata }),
            frame({
              candidates: [{ content: { parts: [{ text: ", part two." }] } }],
              usageMetadata,
            }),
          ),
        ),
      ),
    ).rejects.toThrow("stream closed before finishReason");
  });

  it("does not complete open tool arguments at end of stream", async () => {
    const events: TranslatedEvent[] = [];
    async function collect(): Promise<void> {
      for await (const event of translateResponseAntigravity(
        body(
          frame({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        id: "call_1",
                        name: "Read",
                        args: { file_path: "/workspace/a.ts" },
                        willContinue: true,
                      },
                    },
                  ],
                },
              },
            ],
          }),
        ),
      ))
        events.push(event);
    }
    await expect(collect()).rejects.toThrow("stream closed before finishReason");
    expect(visible(events)).toContainEqual({ kind: "tool_call_start", id: "call_1", name: "Read" });
    expect(visible(events).some((event) => event.kind === "tool_call_complete")).toBe(false);
    expect(visible(events).some((event) => event.kind === "message_stop")).toBe(false);
  });

  it("preserves a normal terminal frame and consolidated usage", async () => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(
          body(
            frame({
              candidates: [{ content: { role: "model", parts: [{ text: "Complete reply." }] } }],
            }),
            frame({
              candidates: [{ finishReason: "STOP" }],
              usageMetadata: {
                promptTokenCount: 120,
                candidatesTokenCount: 4,
                totalTokenCount: 124,
              },
            }),
          ),
        ),
      ),
    );
    expect(events.filter((event) => event.kind === "usage")).toHaveLength(1);
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  it("does not treat model-authored quoted notice text as a service refusal", async () => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(
          body(
            frame({
              candidates: [
                {
                  content: { role: "model", parts: [{ text: NOTICE_TEXT }] },
                  finishReason: "STOP",
                },
              ],
            }),
          ),
        ),
      ),
    );
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  it("does not use a notice-shaped fragment to complete preceding partial output", async () => {
    await expect(
      Array.fromAsync(
        translateResponseAntigravity(
          body(
            frame({ candidates: [{ content: { parts: [{ text: "Partial answer. " }] } }] }),
            PROMPT_REFUSED_BODY,
          ),
        ),
      ),
    ).rejects.toThrow("stream closed before finishReason");
  });

  it("consumes the real terminal frame after a role-only frame and a notice-like prefix", async () => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(
          body(
            frame({ candidates: [{ content: { role: "model", parts: [] } }] }),
            frame({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: "The prompt could not be submitted. The prompt contains sensitive words that violate Google's example, not a real refusal.",
                      },
                    ],
                  },
                },
              ],
            }),
            frame({ candidates: [{ finishReason: "STOP" }] }),
          ),
        ),
      ),
    );
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  it("lets a real terminal frame resolve an exact notice quotation", async () => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(
          body(PROMPT_REFUSED_BODY, frame({ candidates: [{ finishReason: "STOP" }] })),
        ),
      ),
    );
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
  });

  it("does not classify a truncated prefix as the complete submission notice", async () => {
    await expect(
      Array.fromAsync(
        translateResponseAntigravity(
          body(
            frame({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: "The prompt could not be submitted. The prompt contains sensitive words that violate Google's example",
                      },
                    ],
                  },
                },
              ],
            }),
          ),
        ),
      ),
    ).rejects.toThrow("stream closed before finishReason");
  });

  it("ends a body that carried only a thought signature as an unconfirmed empty stop", async () => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(
          body(frame({ candidates: [{ content: { parts: [{ thoughtSignature: "c2ln" }] } }] })),
        ),
      ),
    );
    expect(events).toEqual([
      { kind: "message_start" },
      { kind: "thinking_signature", signature: "c2ln" },
      { kind: "message_stop", stop_reason: "stop", unconfirmedEnd: {} },
    ]);
  });

  it("ends an empty body as an unconfirmed stop", async () => {
    const events = visible(await Array.fromAsync(translateResponseAntigravity(body())));
    expect(events).toEqual([{ kind: "message_stop", stop_reason: "stop", unconfirmedEnd: {} }]);
  });

  it("preserves transport failure instead of emitting a successful stop", async () => {
    async function* brokenBody(): AsyncIterable<Uint8Array> {
      yield Buffer.from(
        frame({ candidates: [{ content: { parts: [{ text: "Partial answer." }] } }] }),
      );
      throw new Error("socket interrupted");
    }
    await expect(Array.fromAsync(translateResponseAntigravity(brokenBody()))).rejects.toThrow(
      "socket interrupted",
    );
  });
});

describe("a finish reason other than a normal end", () => {
  it.each([
    "OTHER",
    "LANGUAGE",
    "AN_UNLISTED_REASON",
  ])("keeps the reply's text and stop, and marks the %s end unconfirmed", async (finishReason) => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(
          body(frame({ candidates: [{ content: { parts: [{ text: "Reply." }] }, finishReason }] })),
        ),
      ),
    );
    expect(events).toContainEqual({ kind: "text_delta", text: "Reply." });
    expect(events.at(-1)).toEqual({
      kind: "message_stop",
      stop_reason: "stop",
      unconfirmedEnd: { finishReason },
    });
  });

  it.each([
    ["MAX_TOKENS", "length"],
    ["MALFORMED_FUNCTION_CALL", "tool_calls"],
  ])("leaves the %s end as its own stop reason", async (finishReason, stopReason) => {
    const events = visible(
      await Array.fromAsync(
        translateResponseAntigravity(body(frame({ candidates: [{ finishReason }] }))),
      ),
    );
    expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: stopReason });
  });
});
