import { describe, expect, it } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import { geminiSanitizeSchema } from "@/engine/providers/_shared/gemini-wire.ts";
import { sortToolPayloads } from "@/engine/providers/antigravity/tool-encoding.ts";
import { translateRequestAntigravity } from "@/engine/providers/antigravity/translate.ts";
import { allSchemas } from "@/engine/tools/index.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

const SCHEMA_KEY_ORDER = [
  "type",
  "format",
  "title",
  "description",
  "nullable",
  "default",
  "items",
  "minItems",
  "maxItems",
  "enum",
  "properties",
  "propertyOrdering",
  "required",
  "minProperties",
  "maxProperties",
  "minimum",
  "maximum",
  "minLength",
  "maxLength",
  "pattern",
  "example",
  "oneOf",
  "anyOf",
  "allOf",
];
const TYPE_NAMES = ["STRING", "NUMBER", "INTEGER", "BOOLEAN", "ARRAY", "OBJECT", "NULL"];

function ctx(model: string): RequestContext {
  return {
    provider: "antigravity",
    model,
    effort: null,
    permissionMode: "default",
    sessionId: "tool-encoding-session",
    cwd: "/fixture",
  } as unknown as RequestContext;
}

const hello: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

type Declaration = { name: string; parameters: unknown };

function declarations(model: string, tools: unknown[]): Declaration[] {
  const request = translateRequestAntigravity(ctx(model), hello, tools) as {
    tools: Array<{ functionDeclarations: Declaration[] }>;
  };
  return request.tools.flatMap((entry) => entry.functionDeclarations);
}

const roster = allSchemas.map((schema) => ({
  name: schema.name,
  description: schema.description,
  input_schema: schema.inputSchema,
}));

const choiceFixture = {
  name: "choice_fixture",
  description: "Exercises choice combinators and enum branches",
  input_schema: {
    type: "object",
    properties: {
      status: {
        anyOf: [
          { type: "string", enum: ["pending", "in_progress", "completed"] },
          { type: "string" },
        ],
      },
    },
  },
};

function sortedByBytes(names: string[]): string[] {
  return [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

interface Seen {
  nested: number;
  objectItems: number;
  enums: number;
  choices: number;
}

/** Every schema node of a declaration, checked for the service's encoding. */
function expectSchemaEncoding(node: unknown, seen: Seen, depth = 0): void {
  if (!isRecord(node)) return;
  const keys = Object.keys(node);
  const ranks = keys.map((key) => SCHEMA_KEY_ORDER.indexOf(key));
  expect(ranks).not.toContain(-1);
  expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  if ("type" in node) expect(TYPE_NAMES).toContain(node.type as string);
  if (Array.isArray(node.enum)) seen.enums += 1;
  if (isRecord(node.properties)) {
    const names = Object.keys(node.properties);
    expect(names).toEqual(sortedByBytes(names));
    if (depth > 0) seen.nested += 1;
    for (const child of Object.values(node.properties))
      expectSchemaEncoding(child, seen, depth + 1);
  }
  if (isRecord(node.items)) {
    if (isRecord(node.items.properties)) seen.objectItems += 1;
    expectSchemaEncoding(node.items, seen, depth + 1);
  }
  for (const key of ["anyOf", "oneOf", "allOf"]) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    seen.choices += 1;
    for (const branch of branches) expectSchemaEncoding(branch, seen, depth + 1);
  }
}

const COUNT_KEYS = [
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "minLength",
  "maxLength",
];

function decodedField(key: string, value: unknown): unknown {
  if (key === "type" && typeof value === "string") return value.toLowerCase();
  if (COUNT_KEYS.includes(key) && typeof value === "string") return Number(value);
  if (key === "default" || key === "example") return value;
  return decodedSchema(value);
}

/** The encoded schema with type names back in lower case and counts back as numbers. */
function decodedSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(decodedSchema);
  if (!isRecord(node)) return node;
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, decodedField(key, value)]),
  );
}

describe("tool declarations in the service's schema encoding", () => {
  it.each([
    "gemini-4-carbon",
    "claude-sonnet-5-5",
  ])("encodes every schema of the bundled tool roster for %s", (model) => {
    const seen: Seen = { nested: 0, objectItems: 0, enums: 0, choices: 0 };
    const sent = declarations(model, roster);
    expect(sent.map((decl) => decl.name)).toHaveLength(roster.length);
    for (const decl of sent) expectSchemaEncoding(decl.parameters, seen);
    expect(seen.nested).toBeGreaterThan(0);
    expect(seen.objectItems).toBeGreaterThan(0);
    expect(seen.enums).toBeGreaterThan(0);
    const [choiceDecl] = declarations(model, [choiceFixture]);
    expectSchemaEncoding(choiceDecl!.parameters, seen);
    if (model.startsWith("gemini")) expect(seen.choices).toBeGreaterThan(0);
  });

  it("changes only case, order and count notation: the content is the sanitized schema", () => {
    const sent = declarations("gemini-4-carbon", roster);
    sent.forEach((decl, index) => {
      expect(decodedSchema(decl.parameters)).toEqual(
        geminiSanitizeSchema(roster[index]!.input_schema),
      );
    });
  });

  it("writes a nested declaration in message order with sorted properties", () => {
    const [decl] = declarations("gemini-4-carbon", [
      {
        name: "plan",
        description: "Plan steps",
        input_schema: {
          required: ["steps", "title"],
          properties: {
            title: { maxLength: 80, description: "Title", type: "string" },
            steps: {
              description: "Steps",
              type: "array",
              items: {
                properties: {
                  status: { enum: ["todo", "done"], type: "string" },
                  owner: { anyOf: [{ type: "string" }, { type: "null" }] },
                },
                type: "object",
                required: ["status"],
              },
              minItems: 1,
            },
            Zone: { type: ["integer", "null"], default: { z: 1, a: 2 } },
          },
          type: "object",
        },
      },
    ]);
    expect(JSON.stringify(decl!.parameters)).toBe(
      '{"type":"OBJECT","properties":{' +
        '"Zone":{"type":"INTEGER","nullable":true,"default":{"a":2,"z":1}},' +
        '"steps":{"type":"ARRAY","description":"Steps","items":{"type":"OBJECT","properties":{' +
        '"owner":{"anyOf":[{"type":"STRING"},{"type":"NULL"}]},' +
        '"status":{"type":"STRING","enum":["todo","done"]}},"required":["status"]},"minItems":"1"},' +
        '"title":{"type":"STRING","description":"Title","maxLength":"80"}},' +
        '"required":["steps","title"]}',
    );
  });
});

describe("function call arguments and tool results", () => {
  it("replays a call's arguments sorted by key at every depth", () => {
    const messages: Message[] = [
      ...hello,
      {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call-1",
            name: "Bash",
            input: {
              toolSummary: "list",
              CommandLine: "ls",
              options: { z: true, a: [{ y: 1, b: 2 }] },
            },
          },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool_result", tool_use_id: "call-1", content: "a, b" }],
      },
    ];
    const request = translateRequestAntigravity(ctx("gemini-4-carbon"), messages, []) as {
      contents: unknown[];
    };
    expect(JSON.stringify(request.contents.slice(1))).toBe(
      '[{"role":"model","parts":[{"functionCall":{"id":"call-1","name":"Bash",' +
        '"args":{"CommandLine":"ls","options":{"a":[{"b":2,"y":1}],"z":true},"toolSummary":"list"}},' +
        '"thoughtSignature":"skip_thought_signature_validator"}]},' +
        '{"role":"model","parts":[{"functionResponse":{"id":"call-1","name":"Bash",' +
        '"response":{"output":"a, b"}}}]}]',
    );
  });

  it("sorts a tool result's response by key at every depth", () => {
    const contents = sortToolPayloads([
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call-2",
              name: "Read",
              response: { output: "x", error: { reason: "r", code: 2 } },
            },
          },
          { text: "kept", z: 1, a: 2 },
        ],
      },
    ]);
    expect(JSON.stringify(contents)).toBe(
      '[{"role":"user","parts":[{"functionResponse":{"id":"call-2","name":"Read",' +
        '"response":{"error":{"code":2,"reason":"r"},"output":"x"}}},{"text":"kept","z":1,"a":2}]}]',
    );
  });
});
