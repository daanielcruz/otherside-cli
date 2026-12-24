import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSchemaDefaults } from "@/engine/tools/_infra/validate.ts";
import { AskUserQuestion } from "@/engine/tools/builtins/askuserquestion.ts";
import { Edit } from "@/engine/tools/builtins/edit/edit.ts";
import { ToolSearch } from "@/engine/tools/builtins/mcp/toolsearch.ts";
import { clearReadStateForScope, readSetInsert } from "@/engine/tools/builtins/read/state.ts";
import { dispatch, type PipelineDeps } from "@/engine/tools/pipeline.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext, ScopedToolHandler } from "@/kernel/std/types/request.ts";

const SCOPE = "pipeline-input-defaults";

function baseContext(handlers: ScopedToolHandler[]): RequestContext {
  return {
    provider: "anthropic",
    model: "test",
    effort: null,
    permissionMode: "default",
    sessionId: SCOPE,
    parentThreadId: SCOPE,
    agentOwnerId: SCOPE,
    cwd: tmpdir(),
    scopedToolHandlers: new Map(handlers.map((handler) => [handler.schema.name, handler])),
  } as RequestContext;
}

const allowAll: PipelineDeps = { permission: async () => "allow", hooks: [] };

/** Runs one call to `handler` with its declared schema, keeping the input it is run with. */
async function dispatchRecorded(
  handler: ScopedToolHandler,
  input: unknown,
  deps: PipelineDeps = allowAll,
): Promise<{ result: ToolResult; ran: unknown[] }> {
  const ran: unknown[] = [];
  const recorder: ScopedToolHandler = {
    ...handler,
    run: async (call): Promise<ToolResult> => {
      ran.push(call.input);
      return { tool_use_id: call.id, content: "ran" };
    },
  };
  const call: ToolCall = { id: `call-${handler.schema.name}`, name: handler.schema.name, input };
  const result = await dispatch(call, baseContext([recorder]), deps);
  return { result, ran };
}

function inputValidationError(id: string, message: string): ToolResult {
  return {
    tool_use_id: id,
    content: `<tool_use_error>InputValidationError: ${message}</tool_use_error>`,
    is_error: true,
  };
}

const twoOptions = [
  { label: "Yes", description: "Go ahead" },
  { label: "No", description: "Stop here" },
];

describe("ToolSearch max_results (z.number().optional().default(5))", () => {
  test("a call without max_results runs with 5", async () => {
    const { result, ran } = await dispatchRecorded(ToolSearch, { query: "select:WebFetch" });

    expect(result).toEqual({ tool_use_id: "call-ToolSearch", content: "ran" });
    expect(ran).toEqual([{ query: "select:WebFetch", max_results: 5 }]);
  });

  test("a max_results the model sent is kept", async () => {
    const { ran } = await dispatchRecorded(ToolSearch, { query: "slack", max_results: 2 });

    expect(ran).toEqual([{ query: "slack", max_results: 2 }]);
  });

  test("PreToolUse hooks see the filled default", async () => {
    const hookSaw: unknown[] = [];
    const { ran } = await dispatchRecorded(
      ToolSearch,
      { query: "select:WebFetch" },
      {
        permission: async () => "allow",
        hooks: [
          {
            preToolUse: async (call) => {
              hookSaw.push(call.input);
              return call;
            },
          },
        ],
      },
    );

    expect(hookSaw).toEqual([{ query: "select:WebFetch", max_results: 5 }]);
    expect(ran).toEqual([{ query: "select:WebFetch", max_results: 5 }]);
  });

  test("a missing query is reported exactly as before when max_results is sent", async () => {
    const { result, ran } = await dispatchRecorded(ToolSearch, { max_results: 3 });

    expect(result).toEqual(
      inputValidationError(
        "call-ToolSearch",
        "ToolSearch failed due to the following issue:\nThe required parameter `query` is missing",
      ),
    );
    expect(ran).toHaveLength(0);
  });

  test("a missing query is the only issue when max_results is left out too", async () => {
    const { result, ran } = await dispatchRecorded(ToolSearch, {});

    expect(result).toEqual(
      inputValidationError(
        "call-ToolSearch",
        "ToolSearch failed due to the following issue:\nThe required parameter `query` is missing",
      ),
    );
    expect(ran).toHaveLength(0);
  });

  test("a null max_results is still a type error, not a default", async () => {
    const { result, ran } = await dispatchRecorded(ToolSearch, { query: "x", max_results: null });

    expect(result).toEqual(
      inputValidationError(
        "call-ToolSearch",
        "ToolSearch failed due to the following issue:\nThe parameter `max_results` type is expected as `number` but provided as `null`",
      ),
    );
    expect(ran).toHaveLength(0);
  });
});

describe("AskUserQuestion questions[].multiSelect (z.boolean().default(false))", () => {
  test("a question without multiSelect runs with false", async () => {
    const { result, ran } = await dispatchRecorded(AskUserQuestion, {
      questions: [
        { question: "Ship it?", header: "Ship", options: twoOptions },
        { question: "Which?", header: "Pick", options: twoOptions, multiSelect: true },
      ],
    });

    expect(result.content).toBe("ran");
    expect(ran).toEqual([
      {
        questions: [
          { question: "Ship it?", header: "Ship", options: twoOptions, multiSelect: false },
          { question: "Which?", header: "Pick", options: twoOptions, multiSelect: true },
        ],
      },
    ]);
  });

  test("a question missing header reports only header, not multiSelect", async () => {
    const { result, ran } = await dispatchRecorded(AskUserQuestion, {
      questions: [{ question: "Ship it?", options: twoOptions }],
    });

    expect(result).toEqual(
      inputValidationError(
        "call-AskUserQuestion",
        "AskUserQuestion failed due to the following issue:\nThe required parameter `questions[0].header` is missing",
      ),
    );
    expect(ran).toHaveLength(0);
  });
});

describe("Edit replace_all (semanticBoolean(z.boolean().default(false).optional()))", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "otherside-input-defaults-"));
  });

  afterEach(() => {
    clearReadStateForScope(SCOPE);
    removeScratch(root);
  });

  test("a call without replace_all reaches the handler with it absent", async () => {
    const input = { file_path: "/tmp/a.txt", old_string: "a", new_string: "b" };
    const { result, ran } = await dispatchRecorded(Edit, input);

    expect(result.content).toBe("ran");
    expect(ran).toStrictEqual([input]);
  });

  test("a call without replace_all behaves as replace_all false", async () => {
    const filePath = join(root, "twice.txt");
    writeFileSync(filePath, "same\nsame\n");
    readSetInsert(SCOPE, filePath, "same\nsame\n");

    const result = await dispatch(
      {
        id: "edit-twice",
        name: "Edit",
        input: { file_path: filePath, old_string: "same", new_string: "other" },
      },
      baseContext([Edit]),
      allowAll,
    );

    expect(result).toEqual({
      tool_use_id: "edit-twice",
      content: "`old_string` appears 2 times — pass `replace_all: true` or supply more context",
      is_error: true,
    });
    expect(readFileSync(filePath, "utf8")).toBe("same\nsame\n");
  });
});

describe("inputs passed through without defaults", () => {
  const defaultedSchema = {
    type: "object",
    properties: { query: { type: "string" }, limit: { type: "number", default: 10 } },
    required: ["query"],
  };

  function handlerNamed(name: string): ScopedToolHandler {
    return {
      schema: { name, description: "test", inputSchema: defaultedSchema },
      run: async (call): Promise<ToolResult> => ({ tool_use_id: call.id, content: "ran" }),
    };
  }

  test("an MCP tool gets the server's schema defaults left to the server", async () => {
    const { ran } = await dispatchRecorded(handlerNamed("mcp__srv__lookup"), { query: "x" });

    expect(ran).toStrictEqual([{ query: "x" }]);
  });

  test("a StructuredOutput held to the caller's schema gets no default filled in", async () => {
    const { ran } = await dispatchRecorded(handlerNamed("StructuredOutput"), { query: "x" });

    expect(ran).toStrictEqual([{ query: "x" }]);
  });
});

describe("withSchemaDefaults", () => {
  test("a property named default is not a declared default", () => {
    const schema = {
      type: "object",
      properties: { id: { type: "string" }, default: { type: "number" } },
    };
    const input = { id: "q1" };

    expect(withSchemaDefaults(schema, input)).toBe(input);
  });

  test("filling leaves the model's input untouched", () => {
    const schema = {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: { type: "object", properties: { on: { type: "boolean", default: false } } },
        },
      },
    };
    const input = { items: [{}, { on: true }] };

    expect(withSchemaDefaults(schema, input)).toEqual({ items: [{ on: false }, { on: true }] });
    expect(input).toEqual({ items: [{}, { on: true }] });
  });
});
