import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import {
  translateRequestAntigravity,
  translateResponseAntigravity,
} from "@/engine/providers/antigravity/translate.ts";
import { writeJson } from "@/engine/providers/antigravity/wire-json.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import wire from "./fixtures/code-assist-wire.json";

const MODEL = "gemini-4-carbon";

function ctx(): RequestContext {
  return {
    provider: "antigravity",
    model: MODEL,
    effort: "medium",
    permissionMode: "default",
    sessionId: "code-assist-wire-session",
    cwd: "/tmp",
  } as unknown as RequestContext;
}

interface WireContent {
  role: string;
  parts: Record<string, unknown>[];
}

function contentsFor(messages: Message[], tools: unknown[] = []): WireContent[] {
  return (translateRequestAntigravity(ctx(), messages, tools) as { contents: WireContent[] })
    .contents;
}

/** The reply a recorded stream assembles into, stamped as this model's own. */
async function replyFromStream(stream: string): Promise<Message> {
  async function* body(): AsyncIterable<Uint8Array> {
    yield Buffer.from(stream, "utf8");
  }
  let thinking = "";
  let text = "";
  let signature = "";
  for await (const ev of translateResponseAntigravity(body())) {
    if (ev.kind === "thinking_delta") thinking += ev.text;
    if (ev.kind === "text_delta") text += ev.text;
    if (ev.kind === "thinking_signature") signature = ev.signature;
  }
  const produced = { producedBy: "antigravity", producedModel: MODEL } as const;
  return {
    role: "assistant",
    ...produced,
    content: [
      { type: "thinking", text: thinking, signature, ...produced },
      { type: "text", text },
    ],
  };
}

let priorConfigDir: string | undefined;
beforeAll(() => {
  priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = "/nonexistent-code-assist-wire-config";
});
afterAll(() => {
  if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
});

function parametersFor(schema: unknown): string {
  const request = translateRequestAntigravity(
    ctx(),
    [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    [{ name: "ask_question", description: "Ask the user.", input_schema: schema }],
  ) as { tools: { functionDeclarations: { parameters: Record<string, unknown> }[] }[] };
  const parameters = request.tools[0]?.functionDeclarations[0]?.parameters ?? {};
  return writeJson(parameters, ", ");
}

describe("code assist tool declarations", () => {
  it("writes schema counts as decimal strings", () => {
    const schema = {
      type: "object",
      properties: {
        questions: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["question", "options"],
            properties: {
              question: { type: "string", description: "The question.", minLength: 1 },
              options: {
                type: "array",
                description: "Answers to pick from.",
                items: { type: "string" },
                minItems: 2,
              },
              is_multi_select: { type: "boolean", description: "Several answers allowed." },
            },
          },
        },
      },
      required: ["questions"],
    };
    expect(parametersFor(schema)).toBe(wire.schemaCounts.parameters);
  });

  it("types a typeless node by its properties, then its items, and leaves an enum untyped", () => {
    const schema = {
      type: "object",
      properties: {
        list: { items: { type: "string" } },
        both: { properties: { a: { type: "string" } }, items: { type: "string" } },
        choice: { enum: ["a", "b"] },
      },
    };
    expect(parametersFor(schema)).toBe(
      '{"type":"OBJECT", "properties":{' +
        '"both":{"type":"OBJECT", "items":{"type":"STRING"}, "properties":{"a":{"type":"STRING"}}}, ' +
        '"choice":{"enum":["a", "b"]}, ' +
        '"list":{"type":"ARRAY", "items":{"type":"STRING"}}}}',
    );
  });
});

describe("code assist request contents", () => {
  it("replays a final reply's thought text ahead of its signed text", async () => {
    const reply = await replyFromStream(wire.finalReply.stream);
    const contents = contentsFor([
      { role: "user", content: [{ type: "text", text: "Read the files." }] },
      reply,
      { role: "user", content: [{ type: "text", text: "Reply with OK." }] },
    ]);
    expect(writeJson(contents[1] as unknown as Record<string, unknown>, ", ")).toBe(
      wire.finalReply.replayedContent,
    );
  });

  it("drops blank model text ahead of a call and keeps other text as written", () => {
    const call = { type: "tool_use", id: "call_1", name: "Read", input: {} } as const;
    const contents = contentsFor([
      { role: "user", content: [{ type: "text", text: "Read it." }] },
      { role: "assistant", content: [{ type: "text", text: " \n\n" }, call] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "x" }] },
      { role: "assistant", content: [{ type: "text", text: " Done.\n" }] },
    ]);
    expect(contents[1]?.parts.map((part) => Object.keys(part)[0])).toEqual(["functionCall"]);
    expect(contents[3]?.parts).toEqual([{ text: " Done.\n" }]);
  });

  it("returns a failed call's text as its error and a successful one's as its output", () => {
    const read = (id: string) => ({ type: "tool_use", id, name: "Read", input: {} }) as const;
    const contents = contentsFor([
      { role: "user", content: [{ type: "text", text: "Read both." }] },
      { role: "assistant", content: [read("call_1"), read("call_2")] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "File does not exist.",
            is_error: true,
          },
          { type: "tool_result", tool_use_id: "call_2", content: "alpha" },
        ],
      },
    ]);
    const responses = contents[2]?.parts.map((part) => part.functionResponse);
    expect(responses?.map((response) => Object.keys(response as object))).toEqual([
      wire.toolResultPartKeys,
      wire.toolResultPartKeys,
    ]);
    expect(responses).toEqual([
      { id: "call_1", name: "Read", response: { error: "File does not exist." } },
      { id: "call_2", name: "Read", response: { output: "alpha" } },
    ]);
  });

  it("sends a user message's adjacent text blocks as one text part", () => {
    const [first] = contentsFor([
      {
        role: "user",
        content: [
          { type: "text", text: "Read part1.txt." },
          { type: "text", text: "<system-reminder>\nTools are ready.\n</system-reminder>" },
          { type: "text", text: "<system-reminder>\nServers are ready.\n</system-reminder>" },
        ],
      },
    ]);
    expect(first?.parts.map((part) => Object.keys(part).sort())).toEqual(
      wire.firstUserContentShape,
    );
    expect(first?.parts[0]?.text).toBe(
      "Read part1.txt.\n<system-reminder>\nTools are ready.\n</system-reminder>\n<system-reminder>\nServers are ready.\n</system-reminder>",
    );
  });

  it("keeps media after the text it follows", () => {
    const image = { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } as const;
    const [first] = contentsFor([
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this." },
          { type: "text", text: "And this." },
          { type: "image", source: image },
          { type: "text", text: "Then answer." },
        ],
      },
    ]);
    expect(first?.parts).toEqual([
      { text: "Look at this.\nAnd this." },
      { inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
      { text: "Then answer." },
    ]);
  });
});

describe("an input the user stopped before any reply", () => {
  const stopped: Message[] = [
    {
      role: "user",
      content: [
        { type: "text", text: "first input" },
        { type: "text", text: "[Request interrupted by user]\n" },
        { type: "text", text: "second input" },
      ],
    },
  ];

  it("stays a user content of its own, ahead of the input that followed", () => {
    const contents = contentsFor(stopped);
    expect(contents.map((content) => content.role)).toEqual(["user", "user"]);
    expect(contents[1]?.parts).toEqual([{ text: "second input" }]);
  });

  it("is counted as a request made and an execution closed", () => {
    const request = translateRequestAntigravity(ctx(), stopped, []) as {
      labels: Record<string, string>;
    };
    expect(request.labels.last_step_index).toBe("1");
    expect(request.labels.request_id).toEndWith("-1");
    expect(request.labels.last_execution_id).toBeDefined();
  });

  it("keeps the stop inside the reply's follow-up when the model had begun to answer", () => {
    const contents = contentsFor([
      { role: "user", content: [{ type: "text", text: "first input" }] },
      { role: "assistant", content: [{ type: "text", text: "partial" }] },
      {
        role: "user",
        content: [
          { type: "text", text: "[Request interrupted by user]\n" },
          { type: "text", text: "second input" },
        ],
      },
    ]);
    expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
  });
});
