import { describe, expect, test } from "bun:test";
import {
  geminiBuildContents,
  geminiSanitizeSchema,
  geminiToolsToFunctionDeclarations,
  mapGeminiFinishReason,
} from "@/engine/providers/_shared/gemini-wire.ts";
import agentTool from "@/harness/tools/Agent/tool.json" with { type: "json" };

import type { Message } from "@/kernel/std/types/message.ts";

test("late hook context appends to the conversation without rewriting an established Gemini prefix", () => {
  const prefix: Message[] = [
    { role: "system", content: [{ type: "text", text: "FIXED_ROOT" }] },
    { role: "user", content: [{ type: "text", text: "prompt" }] },
  ];
  const before = geminiBuildContents(prefix);
  const after = geminiBuildContents([
    ...prefix,
    {
      role: "system",
      content: [
        { type: "text", text: "HOOK_ONE", reminder_type: "prompt_submit_context" },
        { type: "text", text: "HOOK_TWO", reminder_type: "prompt_submit_context" },
      ],
    },
  ]);
  expect(after.systemText).toBe(before.systemText);
  expect(after.contents.slice(0, before.contents.length)).toEqual(before.contents);
  expect(after.contents.at(-1)).toEqual({ role: "user", parts: [{ text: "HOOK_ONE\nHOOK_TWO" }] });
});

describe("geminiSanitizeSchema", () => {
  test("removes errorMessage from items of the second property", () => {
    expect(
      geminiSanitizeSchema({
        properties: {
          query: { type: "string" },
          values: { type: "array", items: { type: "string", errorMessage: "Invalid value" } },
        },
      }),
    ).toEqual({
      properties: {
        query: { type: "string" },
        values: { type: "array", items: { type: "string" } },
      },
      type: "object",
    });
  });

  test.each([
    "x-mcp-header",
    "readOnly",
    "contentEncoding",
    "customKeyword",
  ])("removes %s from string properties", (keyword) => {
    expect(
      geminiSanitizeSchema({
        type: "object",
        properties: { stripe_context: { type: "string", [keyword]: "annotation" } },
      }),
    ).toEqual({ type: "object", properties: { stripe_context: { type: "string" } } });
  });

  test.each(["allOf", "anyOf", "oneOf"])("removes unknown fields from %s branches", (key) => {
    expect(
      geminiSanitizeSchema({ [key]: [{ type: "string", errorMessage: "Invalid value" }] }),
    ).toEqual({ [key]: [{ type: "string" }] });
  });

  test.each([
    { types: ["string", "null"], expected: { type: "string", nullable: true } },
    { types: ["string"], expected: { type: "string" } },
    {
      types: ["string", "number"],
      expected: { anyOf: [{ type: "string" }, { type: "number" }] },
    },
    {
      types: ["string", "number", "null"],
      expected: { anyOf: [{ type: "string" }, { type: "number" }], nullable: true },
    },
    { types: ["null"], expected: { nullable: true } },
  ])("normalizes type array $types", ({ types, expected }) => {
    expect(geminiSanitizeSchema({ type: types })).toEqual(expected);
  });

  test.each([
    { items: [{ type: "string", readOnly: true }], expected: { type: "string" } },
    {
      items: [{ type: "string", readOnly: true }, { type: "number" }],
      expected: { anyOf: [{ type: "string" }, { type: "number" }] },
    },
  ])("normalizes tuple items $items", ({ items, expected }) => {
    expect(geminiSanitizeSchema({ type: "array", items })).toEqual({
      type: "array",
      items: expected,
    });
  });

  test("drops an empty tuple instead of sending an empty choice list", () => {
    expect(geminiSanitizeSchema({ type: "array", items: [] })).toEqual({ type: "array" });
  });

  test("filters required to declared property names at every depth", () => {
    expect(
      geminiSanitizeSchema({
        required: ["value", "missing", "toString", 1],
        properties: {
          value: {
            type: "array",
            items: { properties: { name: { type: "string" } }, required: ["name", "missing"] },
          },
        },
      }),
    ).toEqual({
      required: ["value"],
      properties: {
        value: {
          type: "array",
          items: { properties: { name: { type: "string" } }, required: ["name"], type: "object" },
        },
      },
      type: "object",
    });
  });

  test.each([
    { required: ["missing"] },
    { properties: {}, required: ["missing"] },
    { properties: { value: { type: "string" } }, required: [] },
  ])("omits required when no declared names remain in $required", (schema) => {
    expect(geminiSanitizeSchema(schema)).not.toHaveProperty("required");
  });

  test("preserves schema keywords used as property names", () => {
    const properties = {
      type: { type: "string" },
      items: { type: "string" },
      errorMessage: { type: "string" },
    };
    expect(geminiSanitizeSchema({ properties, errorMessage: "Invalid object" })).toEqual({
      properties,
      type: "object",
    });
  });

  test("preserves arbitrary default and example data without sanitizing it", () => {
    const data = {
      errorMessage: "data",
      "x-mcp-header": "data",
      readOnly: true,
      additionalProperties: false,
      type: ["string", "null"],
      items: [{ customKeyword: "data" }],
      properties: { arbitrary: { unknown: 1 } },
    };
    const schema = { type: "object", default: data, example: data, readOnly: true };
    const original = structuredClone(schema);
    const result = geminiSanitizeSchema(schema);
    expect(result).toEqual({ type: "object", default: data, example: data });
    expect(result).toHaveProperty("default", data);
    expect(schema).toEqual(original);
  });

  test("coerces integer enum values to strings", () => {
    const result = geminiSanitizeSchema({
      type: "integer",
      enum: [1, 2, 3],
    }) as Record<string, unknown>;

    expect(result.enum).toEqual(["1", "2", "3"]);
  });

  test("removes deprecated annotations without removing a property named deprecated", () => {
    const schema = {
      type: "object",
      deprecated: true,
      properties: {
        deprecated: { type: "boolean", deprecated: false },
        legacy: { type: "string", description: "Legacy value", deprecated: true },
      },
      required: ["deprecated"],
    };
    const original = structuredClone(schema);

    expect(geminiSanitizeSchema(schema)).toEqual({
      type: "object",
      properties: {
        deprecated: { type: "boolean" },
        legacy: { type: "string", description: "Legacy value" },
      },
      required: ["deprecated"],
    });
    expect(schema).toEqual(original);
  });

  test.each([
    "allOf",
    "anyOf",
    "oneOf",
  ])("removes deprecated annotations in array items and %s branches", (combinator) => {
    expect(
      geminiSanitizeSchema({
        type: "array",
        items: {
          [combinator]: [
            { type: "string", deprecated: true },
            {
              type: "object",
              properties: { value: { type: "number", deprecated: false } },
              deprecated: true,
            },
          ],
        },
      }),
    ).toEqual({
      type: "array",
      items: {
        [combinator]: [
          { type: "string" },
          { type: "object", properties: { value: { type: "number" } } },
        ],
      },
    });
  });

  test("leaves string enums unchanged", () => {
    const result = geminiSanitizeSchema({
      type: "string",
      enum: ["low", "medium", "high", "xhigh"],
    }) as Record<string, unknown>;

    expect(result.enum).toEqual(["low", "medium", "high", "xhigh"]);
  });

  test("coerces enums nested in properties", () => {
    const result = geminiSanitizeSchema({
      type: "object",
      properties: {
        level: {
          type: "integer",
          enum: [1, 2, 3],
        },
      },
    }) as Record<string, unknown>;

    const properties = result.properties as Record<string, Record<string, unknown>>;
    expect(properties.level!.enum).toEqual(["1", "2", "3"]);
  });
});

describe("geminiToolsToFunctionDeclarations", () => {
  test("emits string enum values for the Agent schema", () => {
    const result = geminiToolsToFunctionDeclarations([
      {
        name: agentTool.name,
        description: agentTool.description.modelCost,
        input_schema: agentTool.inputSchema,
      },
    ]);

    expect(result).toHaveLength(1);
    const decls = (result[0] as Record<string, unknown>).functionDeclarations as Array<
      Record<string, unknown>
    >;
    expect(decls).toHaveLength(1);

    const parameters = decls[0]!.parameters as Record<string, unknown>;
    const properties = parameters.properties as Record<string, Record<string, unknown>>;
    expect(properties.effort!.enum).toEqual(["low", "medium", "high", "xhigh", "max"]);
  });
});

describe("mapGeminiFinishReason", () => {
  test.each([
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "MODEL_ARMOR",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
  ])("reports a %s block as a refusal", (reason) => {
    expect(mapGeminiFinishReason(reason, false)).toBe("refusal");
  });
});
