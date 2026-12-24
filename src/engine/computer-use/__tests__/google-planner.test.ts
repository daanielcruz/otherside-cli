import { expect, mock, test } from "bun:test";
import { createGooglePlanner } from "../google-planner.ts";

const frame = { data: "first", mimeType: "image/jpeg", width: 640, height: 360 } as const;
const base = {
  apiKey: "fixture",
  model: "gemini-helium",
  signal: new AbortController().signal,
  record: () => {},
};
function event(event_type: string, fields: object = {}) {
  return `event: ${event_type}\r\ndata: ${JSON.stringify({ event_type, ...fields })}\r\n\r\n`;
}
const created = event("interaction.created", { interaction: { id: "turn" } });
const stopped = event("step.stop");
const completed = event("interaction.completed", {
  interaction: {
    id: "turn",
    status: "requires_action",
    usage: {
      total_input_tokens: 4475,
      total_output_tokens: 38,
      total_thought_tokens: 79,
      total_cached_tokens: 0,
    },
  },
});
const headers = { "content-type": "text/event-stream" };
const click = { type: "function_call", name: "click", id: "call", arguments: {} };
function delta(args: string) {
  return event("step.delta", { delta: { type: "arguments_delta", arguments: args } });
}
test("hands off at stop before completion and records measured usage", async () => {
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      source = controller;
    },
  });
  const record = mock(() => {});
  const planner = createGooglePlanner({
    ...base,
    record,
    send: async () => new Response(body, { headers }),
  });
  const steps = planner.start("click", "", frame);
  const start =
    created +
    event("step.start", { step: { type: "thought" } }) +
    event("step.delta", { delta: { type: "thought_signature" } }) +
    stopped +
    event("step.start", { step: click }) +
    delta('{"x":546,') +
    delta('"y":361}') +
    stopped;
  for (const chunk of [start.slice(0, 7), start.slice(7)])
    source.enqueue(new TextEncoder().encode(chunk));
  expect((await steps.next()).value).toMatchObject({
    kind: "action",
    callId: "call",
    command: { kind: "click", x: 349, y: 129 },
  });
  expect(record).not.toHaveBeenCalled();
  source.enqueue(new TextEncoder().encode(completed));
  source.close();
  expect((await steps.next()).done).toBe(true);
  expect(record).toHaveBeenCalledWith("google-cloud", "gemini-helium", 4475, 38, 79, 0, 0, {
    isSideQuestion: true,
    countRequest: true,
    estimated: false,
  });
});
test("streams final model output", async () => {
  const response =
    created +
    event("step.start", { step: { type: "model_output" } }) +
    event("step.delta", { delta: { type: "text", text: "Finished" } }) +
    stopped +
    event("interaction.completed", { interaction: { status: "completed" } });
  const planner = createGooglePlanner({
    ...base,
    send: async () => new Response(response, { headers }),
  });
  expect((await planner.start("goal", "", frame).next()).value).toEqual({
    kind: "done",
    text: "Finished",
  });
});
test("one result per call with approval only inside the confirmed result text", async () => {
  const requests: RequestInit[] = [];
  const safety = { decision: "require_confirmation", explanation: "Verify" };
  const planner = createGooglePlanner({
    ...base,
    stream: false,
    send: async (url, init) => {
      expect(url).toBe("https://generativelanguage.googleapis.com/v1/interactions");
      requests.push(init);
      if (requests.length === 1)
        return Response.json({
          id: "first",
          steps: [
            { ...click, arguments: { x: 0, y: 0, safety_decision: safety } },
            {
              ...click,
              name: "type",
              id: "second",
              arguments: { text: "hello", press_enter: true },
            },
          ],
        });
      return Response.json({
        id: "next",
        steps: [{ type: "model_output", content: [{ type: "text", text: "Finished" }] }],
      });
    },
  });
  const steps = [];
  for await (const step of planner.start("goal", "limits", frame)) steps.push(step);
  expect(steps).toMatchObject([
    { callId: "call", safety, last: true },
    { callId: "second", last: false },
    { callId: "second", last: true },
  ]);
  const results = [{ callId: "second", approved: true }, { callId: "call" }];
  await expect(planner.report([], frame).next()).rejects.toThrow();
  await expect(planner.report(results, frame).next()).rejects.toThrow();
  const continuation = planner.report(
    [
      { callId: "second", approved: true },
      { callId: "call", approved: true },
    ],
    { ...frame, data: "next" },
  );
  expect((await continuation.next()).value).toEqual({ kind: "done", text: "Finished" });
  const first = requests[0];
  expect(first?.method).toBe("POST");
  expect(new Headers(first?.headers).get("x-goog-api-key")).toBe("fixture");
  const common = {
    stream: false,
    system_instruction: "limits",
    generation_config: { thinking_level: "minimal" },
    tools: [
      { type: "computer_use", environment: "desktop" },
      { type: "function", name: "open" },
    ],
  };
  expect(JSON.parse(String(first?.body))).toMatchObject({
    ...common,
    input: [
      { type: "text", text: "goal" },
      { type: "image", data: "first", mime_type: "image/jpeg" },
    ],
  });
  const image = { type: "image", data: "next", mime_type: "image/jpeg" };
  expect(JSON.parse(String(requests[1]?.body))).toMatchObject({
    ...common,
    previous_interaction_id: "first",
    input: [
      {
        type: "function_result",
        name: "click",
        call_id: "call",
        result: [{ type: "text", text: '{"error":null,"safety_acknowledgement":true}' }, image],
      },
      {
        type: "function_result",
        name: "type",
        call_id: "second",
        result: [{ type: "text", text: '{"error":null}' }, image],
      },
    ],
  });
});
test("blocked calls cannot succeed", async () => {
  const planner = createGooglePlanner({
    ...base,
    send: async () =>
      Response.json({
        id: "turn",
        steps: [{ ...click, arguments: { x: 0, y: 0, safety_decision: { decision: "blocked" } } }],
      }),
  });
  const steps = planner.start("goal", "", frame);
  await steps.next();
  await steps.next();
  await expect(
    planner.report([{ callId: "call", approved: true }], frame).next(),
  ).rejects.toThrow();
});
for (const [status, code] of [
  [400, "bad-key"],
  [401, "bad-key"],
  [403, "bad-key"],
  [402, "balance-empty"],
  [429, "rate-limit"],
  [500, "other"],
] as const) {
  test(`closed failure ${status}`, async () => {
    const planner = createGooglePlanner({
      ...base,
      send: async () => new Response("private", { status }),
    });
    await expect(planner.start("goal", "", frame).next()).rejects.toMatchObject({ status, code });
  });
}
test("rejects oversized and truncated responses", async () => {
  for (const [response, code] of [
    [new Response("x".repeat(2097153)), "too-large"],
    [
      new Response(created + event("step.start", { step: click }) + delta("{}"), { headers }),
      "invalid-response",
    ],
    [
      Response.json({
        id: "turn",
        steps: [{ type: "function_call", name: "wait", arguments: {} }],
      }),
      "invalid-response",
    ],
  ] as const) {
    const planner = createGooglePlanner({ ...base, send: async () => response });
    await expect(planner.start("goal", "", frame).next()).rejects.toMatchObject({ code });
  }
});
test("abort prevents dispatch", async () => {
  const send = mock(async () => new Response());
  const planner = createGooglePlanner({ ...base, send, signal: AbortSignal.abort() });
  await expect(planner.start("goal", "", frame).next()).rejects.toMatchObject({ code: "aborted" });
  expect(send).not.toHaveBeenCalled();
});
