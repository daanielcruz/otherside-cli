import { z } from "zod";
import { othersideUserAgent } from "@/engine/providers/_shared/otherside-user-agent.ts";
import { parseSse } from "@/kernel/std/stream/sse.ts";
import { studioHeaders } from "./ai-studio.ts";

const endpoint = "https://generativelanguage.googleapis.com/v1/interactions";
const responseLimit = 2 * 1024 * 1024;
const fields = z.record(z.string(), z.unknown());
const identifier = z.string().trim().min(1);
const functionCall = z.object({
  type: z.literal("function_call"),
  name: identifier,
  id: identifier,
  arguments: fields,
});
const tools = [
  { type: "computer_use", environment: "desktop", enable_prompt_injection_detection: true },
  {
    type: "function",
    name: "open",
    description: "Open an application, folder or HTTPS URL.",
    parameters: {
      type: "object",
      properties: { target: { type: "string" }, intent: { type: "string" } },
      required: ["target"],
    },
  },
];
export type DesktopOptions = {
  apiKey: string;
  model: string;
  thinkingLevel?: "minimal" | "low" | "medium" | "high" | "xhigh";
  stream?: boolean;
  signal: AbortSignal;
  send?: (url: string, init: RequestInit) => Promise<Response>;
};
export type DesktopImage = { mimeType: "image/png" | "image/jpeg"; data: string };
type Result = { name: string; callId: string; error?: string; acknowledged: boolean };
export type DesktopTurn = { constraints: string; image: DesktopImage } & (
  | { goal: string }
  | { previous: string; results: Result[] }
);
export class InteractionError extends Error {
  constructor(
    readonly code:
      | "bad-key"
      | "balance-empty"
      | "rate-limit"
      | "other"
      | "invalid-response"
      | "too-large"
      | "aborted",
    readonly status?: number,
  ) {
    super(`Desktop interaction: ${code}`);
  }
}
function httpError(status: number) {
  if ([400, 401, 403].includes(status)) return new InteractionError("bad-key", status);
  if (status === 402) return new InteractionError("balance-empty", status);
  if (status === 429) return new InteractionError("rate-limit", status);
  return new InteractionError("other", status);
}
function input(turn: DesktopTurn) {
  const image = { type: "image", data: turn.image.data, mime_type: turn.image.mimeType };
  if ("goal" in turn) return [{ type: "text", text: turn.goal }, image];
  return turn.results.map(({ name, callId, error, acknowledged }) => ({
    type: "function_result",
    name,
    call_id: callId,
    result: [
      {
        type: "text",
        text: JSON.stringify({
          error: error ?? null,
          safety_acknowledgement: acknowledged || undefined,
        }),
      },
      image,
    ],
  }));
}
export function desktopRequest(options: DesktopOptions, turn: DesktopTurn): RequestInit {
  return {
    method: "POST",
    redirect: "error",
    signal: options.signal,
    headers: {
      ...studioHeaders(options.apiKey),
      "User-Agent": othersideUserAgent(),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: options.model,
      stream: options.stream ?? true,
      tools,
      system_instruction: turn.constraints || undefined,
      generation_config: { thinking_level: options.thinkingLevel ?? "minimal" },
      previous_interaction_id: "previous" in turn ? turn.previous : undefined,
      input: input(turn),
    }),
  };
}
async function* bounded(body: ReadableStream<Uint8Array>) {
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.byteLength;
    if (bytes > responseLimit) throw new InteractionError("too-large");
    yield chunk;
  }
}
function usageOf(value: unknown) {
  const usage = fields.safeParse(value).data;
  function count(name: string) {
    return z
      .int()
      .nonnegative()
      .safeParse(usage?.[`total_${name}_tokens`] ?? usage?.[`${name}_tokens`]).data;
  }
  return {
    input: count("input"),
    output: count("output"),
    thought: count("thought") ?? count("reasoning"),
    cached: count("cached"),
  };
}
function complete(interaction: Record<string, unknown>, text: string) {
  if (
    interaction.status !== undefined &&
    !["requires_action", "completed"].includes(String(interaction.status))
  )
    throw new InteractionError("invalid-response");
  return {
    type: "completed" as const,
    id: identifier.parse(interaction.id),
    text,
    usage: usageOf(interaction.usage),
  };
}
function output(step: Record<string, unknown>) {
  if (step.type !== "model_output") return "";
  return z
    .array(fields)
    .parse(step.content ?? [])
    .filter((block) => block.type === "text")
    .map((block) => z.string().parse(block.text))
    .join("");
}
async function* jsonSteps(chunks: AsyncIterable<Uint8Array>) {
  const decoder = new TextDecoder();
  let body = "";
  for await (const chunk of chunks) body += decoder.decode(chunk, { stream: true });
  const interaction = fields.parse(JSON.parse(body + decoder.decode()));
  const steps = z.array(fields).parse(interaction.steps);
  const end = complete(interaction, steps.map(output).join(""));
  for (const step of steps) if (step.type === "function_call") yield functionCall.parse(step);
  yield end;
}
async function* streamedSteps(chunks: AsyncIterable<Uint8Array>) {
  let id: unknown;
  let step: Record<string, unknown> | undefined;
  let fragments = "";
  let text = "";
  for await (const { event, data } of parseSse(chunks)) {
    if (!data) continue;
    if (data === "[DONE]") break;
    const packet = fields.parse(JSON.parse(data));
    switch (packet.event_type ?? event) {
      case "interaction.created":
        id = fields.parse(packet.interaction ?? packet).id;
        break;
      case "step.start":
        if (step) throw new InteractionError("invalid-response");
        step = fields.parse(packet.step);
        fragments = "";
        text += output(step);
        break;
      case "step.delta": {
        if (!step) throw new InteractionError("invalid-response");
        const delta = fields.parse(packet.delta);
        if (step.type === "function_call") {
          if (delta.type !== "arguments_delta") throw new InteractionError("invalid-response");
          fragments += z.string().parse(delta.arguments);
        } else if (step.type === "model_output" && typeof delta.text === "string")
          text += delta.text;
        break;
      }
      case "step.stop":
        if (!step) throw new InteractionError("invalid-response");
        if (step.type === "function_call") {
          if (fragments) {
            if (step.arguments !== undefined && Object.keys(fields.parse(step.arguments)).length)
              throw new InteractionError("invalid-response");
            step.arguments = JSON.parse(fragments);
          }
          yield functionCall.parse(step);
        }
        step = undefined;
        break;
      case "interaction.completed": {
        if (step) throw new InteractionError("invalid-response");
        const result = fields.parse(packet.interaction ?? packet);
        if (id && result.id && result.id !== id) throw new InteractionError("invalid-response");
        yield complete(
          { ...result, id: result.id ?? id, usage: result.usage ?? packet.usage },
          text,
        );
        return;
      }
      case "error":
      case "interaction.failed":
        throw new InteractionError("other");
    }
  }
  throw new InteractionError("invalid-response");
}
export async function* desktopInteraction(options: DesktopOptions, turn: DesktopTurn) {
  const { signal, send = fetch } = options;
  try {
    signal.throwIfAborted();
    const response = await send(endpoint, desktopRequest(options, turn));
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw httpError(response.status);
    }
    if (!response.body) throw new InteractionError("invalid-response");
    const chunks = bounded(response.body);
    const stream = response.headers.get("content-type")?.includes("text/event-stream");
    for await (const item of stream ? streamedSteps(chunks) : jsonSteps(chunks)) {
      signal.throwIfAborted();
      yield item;
    }
  } catch (error) {
    if (signal.aborted) throw new InteractionError("aborted");
    if (error instanceof InteractionError) throw error;
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      throw new InteractionError("invalid-response");
    throw new InteractionError("other");
  }
}
