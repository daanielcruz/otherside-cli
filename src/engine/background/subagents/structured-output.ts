import { Ajv } from "ajv";

import StructuredOutputSchema from "@/harness/tools/StructuredOutput/tool.json" with {
  type: "json",
};

export const STRUCTURED_OUTPUT_TOOL_NAME = StructuredOutputSchema.name;

/** What the declared tool says it does — the same words wherever it is declared. */
export const STRUCTURED_OUTPUT_TOOL_DESCRIPTION = StructuredOutputSchema.description;

/**
 * Sent as a message of its own, so it names the tool: a bare "this tool" there has
 * nothing to point at, and a model left guessing searches for a tool to return with.
 */
export const STRUCTURED_OUTPUT_FORCING_INSTRUCTION = `Return your final response by calling the ${STRUCTURED_OUTPUT_TOOL_NAME} tool, which is already declared for this request. Call it exactly once, at the end of your response; its input is your answer, in the requested structured format.`;

export const STRUCTURED_OUTPUT_SUCCESS = "Structured output provided successfully";

export const STRUCTURED_OUTPUT_NUDGE_MESSAGE = `You did not call ${STRUCTURED_OUTPUT_TOOL_NAME}. You MUST call ${STRUCTURED_OUTPUT_TOOL_NAME} to return your answer — the tool input IS your answer. Call it now.`;

type SchemaValidation = { kind: "valid" } | { kind: "mismatch"; error: string };

type CompiledSchema =
  | { kind: "ok"; validate: (input: unknown) => SchemaValidation }
  | { kind: "invalid"; error: string };

const validatorCache = new WeakMap<object, CompiledSchema>();

export function compileOutputSchema(schema: object): CompiledSchema {
  const cached = validatorCache.get(schema);
  if (cached !== undefined) return cached;

  let result: CompiledSchema;
  try {
    const ajv = new Ajv({ allErrors: true });
    if (!ajv.validateSchema(schema)) {
      result = { kind: "invalid", error: ajv.errorsText(ajv.errors) };
    } else {
      const validate = ajv.compile(schema);
      result = {
        kind: "ok",
        validate: (input: unknown): SchemaValidation => {
          if (validate(input)) return { kind: "valid" };
          const errors = (validate.errors ?? [])
            .map((e) => `${e.instancePath || "root"}: ${e.message}`)
            .join(", ");
          return {
            kind: "mismatch",
            error: `Output does not match required schema: ${errors}`,
          };
        },
      };
    }
  } catch (err) {
    result = { kind: "invalid", error: err instanceof Error ? err.message : String(err) };
  }

  validatorCache.set(schema, result);
  return result;
}
