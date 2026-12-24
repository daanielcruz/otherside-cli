import { describe, expect, it } from "bun:test";
import "@/engine/providers/bootstrap.ts";
import {
  buildInferenceHeaders,
  CLI_VERSION,
  fingerprint,
  userAgent,
} from "@/engine/providers/antigravity/fingerprint.ts";
import {
  flattenChoiceCombinators,
  translateRequestAntigravity,
  translateResponseAntigravity,
} from "@/engine/providers/antigravity/translate.ts";
import type { TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

function ctx(model = "claude-sonnet-5-5"): RequestContext {
  return {
    provider: "antigravity",
    model,
    effort: null,
    permissionMode: "default",
    sessionId: "wire-test-session",
    cwd: "/tmp",
  } as unknown as RequestContext;
}

const messages: Message[] = [{ role: "user", content: [{ type: "text", text: "hi" }] }];

const tools = [
  {
    name: "read_file",
    description: "Read a file",
    parameters: { type: "object", properties: { path: { type: "string" } } },
  },
  {
    name: "write_file",
    description: "Write a file",
    parameters: { type: "object", properties: {} },
  },
];

describe("antigravity wire", () => {
  for (const model of ["claude-sonnet-5-5", "gemini-4-carbon"]) {
    it(`keeps late hook context out of the established system instruction for ${model}`, () => {
      const prefix: Message[] = [
        { role: "system", content: [{ type: "text", text: "FIXED_ROOT" }] },
        ...messages,
      ];
      const before = translateRequestAntigravity(ctx(model), prefix, []) as {
        systemInstruction: unknown;
        contents: unknown[];
      };
      const after = translateRequestAntigravity(
        ctx(model),
        [
          ...prefix,
          {
            role: "system",
            content: [
              { type: "text", text: "HOOK_CONTEXT", reminder_type: "prompt_submit_context" },
            ],
          },
        ],
        [],
      ) as typeof before;
      expect(after.systemInstruction).toEqual(before.systemInstruction);
      expect(after.contents.slice(0, before.contents.length)).toEqual(before.contents);
      expect(after.contents.at(-1)).toEqual({ role: "user", parts: [{ text: "HOOK_CONTEXT" }] });
    });
  }
  it("pins the client version, build and platform in its User-Agent", () => {
    const platform = process.platform === "win32" ? "windows" : process.platform;
    const arch = process.arch === "x64" ? "amd64" : process.arch;
    expect(CLI_VERSION).toBe("1.5.14");
    expect(userAgent()).toBe(
      `antigravity/cli/1.5.14 (aidev_client; os_type=${platform}; arch=${arch}; cl=1026970498; auth_method=consumer)`,
    );
  });

  it.each([
    ["gemini-4-hydrogen-low", "LOW"],
    ["gemini-4-hydrogen-medium", "MEDIUM"],
    ["gemini-4-hydrogen-high", "HIGH"],
  ] as const)("asks %s for thinking level %s, never a budget", (wireModel, level) => {
    const body = translateRequestAntigravity(ctx(wireModel), messages, []) as {
      generationConfig: Record<string, unknown>;
    };
    expect(JSON.stringify(body.generationConfig)).toBe(
      JSON.stringify({
        maxOutputTokens: 65536,
        thinkingConfig: { includeThoughts: true, thinkingLevel: level },
      }),
    );
  });

  it("uses the same identity and ordered headers for streaming inference", () => {
    const headers = buildInferenceHeaders({ bearer: "access-placeholder" });
    expect(Object.keys(headers)).toEqual([
      "User-Agent",
      "Transfer-Encoding",
      "Authorization",
      "Content-Type",
      "Accept-Encoding",
    ]);
    expect(headers).toEqual({
      "User-Agent": userAgent(),
      "Transfer-Encoding": "chunked",
      Authorization: "access-placeholder",
      "Content-Type": "application/json",
      "Accept-Encoding": "gzip",
    });
    expect(fingerprint(ctx())).toEqual({
      userAgent: userAgent(),
      extraHeaders: { "Accept-Encoding": "gzip" },
    });
  });

  it("labels omit last_execution_id on a single-user-turn request (9 keys)", () => {
    const req = translateRequestAntigravity(ctx(), messages, tools) as Record<string, unknown>;
    expect(req.toolConfig).toBeUndefined();
    const labels = req.labels as Record<string, string>;
    expect(Object.keys(labels)).toEqual([
      "cascade_id",
      "last_step_index",
      "model_enum",
      "request_id",
      "root_cascade_id",
      "trajectory_id",
      "used_claude",
      "used_claude_conservative",
      "used_non_gemini_model",
    ]);
    expect(labels.last_execution_id).toBeUndefined();
    expect(labels.request_id).toBe(`${labels.trajectory_id}-0`);
  });

  it("encodes native PDF tool results as inlineData only for PDF-capable models", () => {
    const messages: Message[] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "pdf", name: "Read", input: { file_path: "/tmp/a.pdf" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "pdf",
            content: [
              {
                type: "pdf",
                source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
                filename: "a.pdf",
                pageCount: 1,
                bytes: 3,
              },
            ],
          },
        ],
      },
    ];

    const native = translateRequestAntigravity(ctx("gemini-4-hydrogen"), messages, []) as {
      contents: unknown;
    };
    expect(native.contents).toEqual([
      {
        role: "model",
        parts: [
          {
            functionCall: { id: "pdf", name: "Read", args: { file_path: "/tmp/a.pdf" } },
            thoughtSignature: "skip_thought_signature_validator",
          },
        ],
      },
      {
        role: "model",
        parts: [
          {
            functionResponse: {
              id: "pdf",
              name: "Read",
              response: { output: "" },
              parts: [{ inlineData: { mimeType: "application/pdf", data: "cGRm" } }],
            },
          },
        ],
      },
    ]);

    const unsupported = translateRequestAntigravity(ctx(), messages, []) as { contents: unknown };
    expect(unsupported.contents).toEqual([
      {
        role: "model",
        parts: [{ functionCall: { id: "pdf", name: "Read", args: { file_path: "/tmp/a.pdf" } } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "pdf",
              name: "Read",
              response: {
                output:
                  "[PDF content is unavailable on this provider. Re-read the file to provide page images.]",
              },
            },
          },
        ],
      },
    ]);
  });

  it("labels carry last_execution_id when contents has a prior completed execution (10 keys)", () => {
    const continuedMessages: Message[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "again" }] },
    ];
    const req = translateRequestAntigravity(ctx(), continuedMessages, tools) as Record<
      string,
      unknown
    >;
    const labels = req.labels as Record<string, string>;
    expect(Object.keys(labels)).toEqual([
      "cascade_id",
      "last_execution_id",
      "last_step_index",
      "model_enum",
      "request_id",
      "root_cascade_id",
      "trajectory_id",
      "used_claude",
      "used_claude_conservative",
      "used_non_gemini_model",
    ]);
    expect(labels.last_execution_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );
    expect(labels.request_id).toBe(`${labels.trajectory_id}-1`);
  });

  it.each([
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "claude-sonnet-5-5",
  ])("normalizes MCP schemas before building tool entries for %s", (model) => {
    const data = { errorMessage: "data", readOnly: true, items: [{ arbitrary: "data" }] };
    const request = translateRequestAntigravity(ctx(model), messages, [
      ...tools,
      {
        name: "mcp.fixture.lookup",
        description: "Look up a fixture",
        input_schema: {
          properties: {
            stripe_context: { type: "string", "x-mcp-header": "Stripe-Context", readOnly: true },
            values: {
              type: "array",
              items: { type: "string", errorMessage: "Invalid value", contentEncoding: "base64" },
            },
            optional: { type: ["string", "null"] },
            choice: { type: ["string", "number"] },
            tuple: { type: "array", items: [{ type: "string" }, { type: "number" }] },
            type: { type: "string" },
            items: { type: "string" },
            errorMessage: { type: "string" },
            payload: { type: "object", default: data, example: data },
          },
          required: ["stripe_context", "missing"],
        },
      },
    ]) as { tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }> };
    const isClaude = model.startsWith("claude");
    expect(request.tools).toHaveLength(1);
    expect(request.tools[0]!.functionDeclarations.slice(2)).toEqual([
      {
        name: "mcp_fixture_lookup",
        description: "Look up a fixture",
        parameters: {
          properties: {
            stripe_context: { type: "STRING" },
            values: { type: "ARRAY", items: { type: "STRING" } },
            optional: { type: "STRING", nullable: true },
            choice: isClaude ? {} : { anyOf: [{ type: "STRING" }, { type: "NUMBER" }] },
            tuple: {
              type: "ARRAY",
              items: isClaude ? {} : { anyOf: [{ type: "STRING" }, { type: "NUMBER" }] },
            },
            type: { type: "STRING" },
            items: { type: "STRING" },
            errorMessage: { type: "STRING" },
            payload: { type: "OBJECT", default: data, example: data },
          },
          required: ["stripe_context"],
          type: "OBJECT",
        },
      },
    ]);
  });

  it("emits every tool in one functionDeclarations entry, keyed name->description->parameters", () => {
    const req = translateRequestAntigravity(ctx(), messages, tools) as Record<string, unknown>;
    const entries = req.tools as Array<Record<string, unknown>>;
    expect(Array.isArray(entries)).toBe(true);
    expect(entries.length).toBe(1);
    const fds = entries[0]!.functionDeclarations as Array<Record<string, unknown>>;
    for (const fd of fds) expect(Object.keys(fd)).toEqual(["name", "description", "parameters"]);
    const names = fds.map((fd) => fd.name);
    expect(names).toEqual(["read_file", "write_file"]);
  });

  it.each([
    "gemini-4-carbon",
    "gemini-4-hydrogen",
    "claude-sonnet-5-5",
  ])("strips deprecated annotations from MCP parameters for %s", (model) => {
    const request = translateRequestAntigravity(ctx(model), messages, [
      {
        name: "mcp__fixture__lookup",
        description: "Look up a fixture",
        input_schema: {
          type: "object",
          properties: {
            query: { type: "string", deprecated: true },
            options: {
              type: "object",
              properties: { mode: { type: "string", deprecated: false } },
            },
            deprecated: { type: "boolean", deprecated: true },
          },
          required: ["query"],
        },
      },
    ]) as { tools: Array<{ functionDeclarations: Array<Record<string, unknown>> }> };

    expect(request.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "mcp__fixture__lookup",
            description: "Look up a fixture",
            parameters: {
              type: "OBJECT",
              properties: {
                query: { type: "STRING" },
                options: { type: "OBJECT", properties: { mode: { type: "STRING" } } },
                deprecated: { type: "BOOLEAN" },
              },
              required: ["query"],
            },
          },
        ],
      },
    ]);
  });

  describe("flattenChoiceCombinators", () => {
    it("TaskUpdate-shaped status anyOf -> {type: 'string'}", () => {
      const input = {
        anyOf: [
          { type: "string", enum: ["pending", "in_progress", "completed"] },
          { type: "string" },
        ],
      };
      const output = flattenChoiceCombinators(input);
      expect(output).toEqual({ type: "string" });
    });

    it("two enum branches -> merged enum union", () => {
      const input = {
        anyOf: [
          { type: "string", enum: ["pending", "in_progress"] },
          { type: "string", enum: ["completed"] },
        ],
      };
      const output = flattenChoiceCombinators(input);
      expect(output).toEqual({
        type: "string",
        enum: ["pending", "in_progress", "completed"],
      });
    });

    it("mixed types -> combinator dropped", () => {
      const input = {
        description: "some status",
        anyOf: [{ type: "string", enum: ["pending"] }, { type: "number" }],
      };
      const output = flattenChoiceCombinators(input);
      expect(output).toEqual({
        description: "some status",
      });
    });

    it("recursion into nested properties and items", () => {
      const input = {
        type: "object",
        properties: {
          status: {
            anyOf: [
              { type: "string", enum: ["pending"] },
              { type: "string", enum: ["completed"] },
            ],
          },
        },
        items: {
          anyOf: [
            { type: "string", enum: ["a"] },
            { type: "string", enum: ["b"] },
          ],
        },
      };
      const output = flattenChoiceCombinators(input);
      expect(output).toEqual({
        type: "object",
        properties: {
          status: {
            type: "string",
            enum: ["pending", "completed"],
          },
        },
        items: {
          type: "string",
          enum: ["a", "b"],
        },
      });
    });
  });

  it("gemini (non-claude) spec -> schema untouched (anyOf preserved)", () => {
    const geminiCtx = {
      provider: "antigravity",
      model: "gemini-4-hydrogen",
      effort: null,
      permissionMode: "default",
      sessionId: "wire-test-session",
      cwd: "/tmp",
    } as unknown as RequestContext;

    const testTools = [
      {
        name: "test_tool",
        description: "Test tool description",
        parameters: {
          type: "object",
          properties: {
            status: {
              anyOf: [{ type: "string", enum: ["pending", "completed"] }, { type: "string" }],
            },
          },
        },
      },
    ];

    const req = translateRequestAntigravity(geminiCtx, messages, testTools) as Record<
      string,
      unknown
    >;
    const tools = req.tools as Record<string, unknown>[] | undefined;
    const decls = tools?.[0]?.functionDeclarations as Record<string, unknown>[] | undefined;
    const params = decls?.[0]?.parameters as Record<string, unknown> | undefined;
    const properties = params?.properties as Record<string, unknown> | undefined;
    const status = properties?.status as Record<string, unknown> | undefined;
    expect(status?.anyOf).toBeDefined();
    expect(status?.type).toBeUndefined();
  });

  it("claude spec -> schema flattened (anyOf transformed)", () => {
    const claudeCtx = {
      provider: "antigravity",
      model: "claude-sonnet-5-5",
      effort: null,
      permissionMode: "default",
      sessionId: "wire-test-session",
      cwd: "/tmp",
    } as unknown as RequestContext;

    const testTools = [
      {
        name: "test_tool",
        description: "Test tool description",
        parameters: {
          type: "object",
          properties: {
            status: {
              anyOf: [{ type: "string", enum: ["pending", "completed"] }, { type: "string" }],
            },
          },
        },
      },
    ];

    const req = translateRequestAntigravity(claudeCtx, messages, testTools) as Record<
      string,
      unknown
    >;
    const tools = req.tools as Record<string, unknown>[] | undefined;
    const decls = tools?.[0]?.functionDeclarations as Record<string, unknown>[] | undefined;
    const params = decls?.[0]?.parameters as Record<string, unknown> | undefined;
    const properties = params?.properties as Record<string, unknown> | undefined;
    const status = properties?.status as Record<string, unknown> | undefined;
    expect(status?.anyOf).toBeUndefined();
    expect(status?.type).toBe("STRING");
  });

  it("emits a single consolidated usage event when cachedContentTokenCount arrives only on the final SSE frame", async () => {
    const frames = [
      `data: ${JSON.stringify({
        response: {
          candidates: [
            { content: { role: "model", parts: [{ text: "thinking", thought: true }] } },
          ],
          usageMetadata: {
            promptTokenCount: 30_518,
            totalTokenCount: 30_649,
            thoughtsTokenCount: 131,
          },
        },
      })}\n\n`,
      `data: ${JSON.stringify({
        response: {
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: "answer", thoughtSignature: "sig_final" }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 30_786,
            candidatesTokenCount: 138,
            totalTokenCount: 31_357,
            cachedContentTokenCount: 28_018,
            thoughtsTokenCount: 433,
          },
        },
      })}\n\n`,
    ];
    async function* sse(): AsyncIterable<Uint8Array> {
      for (const frame of frames) yield Buffer.from(frame, "utf8");
    }
    const events: TranslatedEvent[] = [];
    for await (const ev of translateResponseAntigravity(sse())) events.push(ev);
    const usages = events.filter((ev) => ev.kind === "usage");
    expect(usages).toEqual([
      {
        kind: "usage",
        inputTokens: 2_768,
        outputTokens: 138,
        thoughtTokens: 433,
        cacheReadInputTokens: 28_018,
      },
    ]);
  });

  describe("usage that arrives after the reply finished", () => {
    const finished = `data: ${JSON.stringify({
      response: {
        candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }],
      },
    })}\n\n`;
    const counters = `data: ${JSON.stringify({
      response: {
        usageMetadata: {
          promptTokenCount: 74,
          candidatesTokenCount: 37,
          totalTokenCount: 111,
          cachedContentTokenCount: 64,
        },
      },
    })}\n\n`;

    async function kinds(frames: string[]): Promise<TranslatedEvent[]> {
      async function* sse(): AsyncIterable<Uint8Array> {
        for (const frame of frames) yield Buffer.from(frame, "utf8");
      }
      const events: TranslatedEvent[] = [];
      for await (const ev of translateResponseAntigravity(sse())) events.push(ev);
      return events.filter((ev) => ev.kind === "usage" || ev.kind === "message_stop");
    }

    it("reports the counters of a frame that follows the finish reason, before the stop", async () => {
      expect(await kinds([finished, counters])).toEqual([
        { kind: "usage", inputTokens: 10, outputTokens: 37, cacheReadInputTokens: 64 },
        { kind: "message_stop", stop_reason: "stop" },
      ]);
    });

    it("still ends a reply whose counters never arrive", async () => {
      expect(await kinds([finished])).toEqual([{ kind: "message_stop", stop_reason: "stop" }]);
    });
  });

  describe("function call arguments streamed in pieces", () => {
    function frame(parts: unknown[], finishReason?: string): string {
      const candidate = {
        content: { role: "model", parts },
        ...(finishReason ? { finishReason } : {}),
      };
      return `data: ${JSON.stringify({ response: { candidates: [candidate] } })}\n\n`;
    }

    async function collect(frames: string[]): Promise<TranslatedEvent[]> {
      async function* sse(): AsyncIterable<Uint8Array> {
        for (const chunk of frames) yield Buffer.from(chunk, "utf8");
      }
      const events: TranslatedEvent[] = [];
      for await (const ev of translateResponseAntigravity(sse())) events.push(ev);
      return events;
    }

    it("assembles the pieces into one call that completes when the call stops continuing", async () => {
      const events = await collect([
        frame([
          {
            functionCall: { id: "call-1", name: "write_file", willContinue: true },
            thoughtSignature: "sig",
          },
        ]),
        frame([
          {
            functionCall: {
              partialArgs: [
                { jsonPath: "$.path", stringValue: "src/a.ts" },
                { jsonPath: "$.content", stringValue: "hello ", willContinue: true },
              ],
              willContinue: true,
            },
          },
        ]),
        frame([
          {
            functionCall: {
              partialArgs: [
                { jsonPath: "$.content", stringValue: "world" },
                { jsonPath: "$.options.overwrite", boolValue: true },
                { jsonPath: "$.lines[0]", numberValue: 3 },
                { jsonPath: "$.mode", nullValue: "NULL_VALUE" },
              ],
              willContinue: true,
            },
          },
        ]),
        frame([{ functionCall: {} }], "STOP"),
      ]);

      expect(events.filter((ev) => ev.kind === "tool_call_start")).toEqual([
        { kind: "tool_call_start", id: "call-1", name: "write_file" },
      ]);
      expect(events.filter((ev) => ev.kind === "tool_call_complete")).toEqual([
        {
          kind: "tool_call_complete",
          id: "call-1",
          name: "write_file",
          input: {
            path: "src/a.ts",
            content: "hello world",
            options: { overwrite: true },
            lines: [3],
            mode: null,
          },
        },
      ]);
      expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
    });

    it("completes a call still open when the reply finishes", async () => {
      const events = await collect([
        frame([{ functionCall: { id: "call-2", name: "read_file", willContinue: true } }]),
        frame(
          [
            {
              functionCall: {
                partialArgs: [{ jsonPath: "$.path", stringValue: "README.md" }],
                willContinue: true,
              },
            },
          ],
          "STOP",
        ),
      ]);

      expect(events.filter((ev) => ev.kind === "tool_call_complete")).toEqual([
        {
          kind: "tool_call_complete",
          id: "call-2",
          name: "read_file",
          input: { path: "README.md" },
        },
      ]);
      expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "tool_calls" });
    });

    it("keeps a call that arrives whole in a single frame", async () => {
      const events = await collect([
        frame(
          [{ functionCall: { id: "call-3", name: "read_file", args: { path: "a.ts" } } }],
          "STOP",
        ),
      ]);

      expect(events.filter((ev) => ev.kind === "tool_call_complete")).toEqual([
        { kind: "tool_call_complete", id: "call-3", name: "read_file", input: { path: "a.ts" } },
      ]);
    });
  });

  describe("blocked responses", () => {
    async function collect(response: Record<string, unknown>): Promise<TranslatedEvent[]> {
      async function* sse(): AsyncIterable<Uint8Array> {
        yield Buffer.from(`data: ${JSON.stringify({ response })}\n\n`);
      }
      return Array.fromAsync(translateResponseAntigravity(sse()));
    }

    it.each([
      "SAFETY",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "OTHER",
      "MODEL_ARMOR",
      "IMAGE_SAFETY",
      "JAILBREAK",
    ])("ends a prompt blocked for %s as a refusal rather than an empty reply", async (reason) => {
      const events = await collect({
        promptFeedback: { blockReason: reason },
        usageMetadata: { promptTokenCount: 12, totalTokenCount: 12 },
      });
      expect(events.at(-1)).toMatchObject({ kind: "message_stop", stop_reason: "refusal" });
      expect(events.filter((event) => event.kind === "usage")).toHaveLength(1);
      expect(events.some((event) => event.kind === "text_delta")).toBe(false);
    });

    it.each([
      { promptFeedback: { blockReason: "SAFETY", blockReasonMessage: "The request was blocked." } },
      { candidates: [{ finishReason: "MODEL_ARMOR", finishMessage: "The request was blocked." }] },
    ])("preserves the service explanation: %j", async (response) => {
      const events = await collect(response);
      expect(events.at(-1)).toEqual({
        kind: "message_stop",
        stop_reason: "refusal",
        refusal: "The request was blocked.",
      });
    });

    it.each([
      { promptFeedback: { blockReason: "SAFETY" } },
      { candidates: [{ finishReason: "SAFETY" }] },
    ])("closes the stream as soon as a refusal arrives: %j", async (response) => {
      let closed = false;
      async function* sse(): AsyncIterable<Uint8Array> {
        try {
          yield Buffer.from(`data: ${JSON.stringify({ response })}\n\n`);
          throw new Error("The terminal frame must end consumption of the stream");
        } finally {
          closed = true;
        }
      }
      const events = await Array.fromAsync(translateResponseAntigravity(sse()));
      expect(events.at(-1)).toMatchObject({ kind: "message_stop", stop_reason: "refusal" });
      expect(closed).toBe(true);
    });

    it.each([
      "",
      "BLOCK_REASON_UNSPECIFIED",
      "BLOCKED_REASON_UNSPECIFIED",
    ])("does not treat an unspecified prompt feedback reason (%s) as a block", async (reason) => {
      const events = await collect({
        promptFeedback: { blockReason: reason },
        candidates: [{ content: { parts: [{ text: "A reply" }] }, finishReason: "STOP" }],
      });
      expect(events.at(-1)).toEqual({ kind: "message_stop", stop_reason: "stop" });
      expect(events).toContainEqual({ kind: "text_delta", text: "A reply" });
    });
  });

  it("raises a bare mid-stream error frame instead of ending the turn as a success", async () => {
    const frames = [
      `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "Partial" }] } }] } })}\n\n`,
      `${JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted", details: [{ reason: "QUOTA_EXHAUSTED" }] } })}\n\n`,
    ];
    async function* sse(): AsyncIterable<Uint8Array> {
      for (const frame of frames) yield Buffer.from(frame, "utf8");
    }
    const events: TranslatedEvent[] = [];
    let thrown: unknown;
    try {
      for await (const ev of translateResponseAntigravity(sse())) events.push(ev);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toMatchObject({ provider: "antigravity", status: 429 });
    expect(events.some((ev) => ev.kind === "message_stop")).toBe(false);
  });

  it("preserves valid contents across in-session transitions (gemini-4-carbon -> gemini-4-hydrogen -> non-antigravity -> claude-sonnet-5-5 -> gemini-4-carbon)", () => {
    const priorConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
    process.env.OTHERSIDE_CONFIG_DIR = "/nonexistent-wire-test-config-dir";
    try {
      const multiTurn: Message[] = [
        { role: "user", content: [{ type: "text", text: "step 1" }] },
        {
          role: "assistant",
          producedBy: "antigravity",
          producedModel: "gemini-4-carbon",
          content: [
            {
              type: "thinking",
              text: "carbon thought",
              signature: "sig_carbon_1",
              producedBy: "antigravity",
              producedModel: "gemini-4-carbon",
            },
            { type: "tool_use", id: "call_carbon", name: "read_file", input: { path: "a.ts" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_carbon", content: "file a" }],
        },
        {
          role: "assistant",
          producedBy: "antigravity",
          producedModel: "gemini-4-carbon",
          content: [
            {
              type: "thinking",
              text: "carbon reply thought",
              signature: "sig_carbon_2",
              producedBy: "antigravity",
              producedModel: "gemini-4-carbon",
            },
            { type: "text", text: "carbon done" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "step 2 on flash" }] },
        {
          role: "assistant",
          producedBy: "antigravity",
          producedModel: "gemini-4-hydrogen",
          content: [
            {
              type: "thinking",
              text: "flash thought",
              signature: "sig_flash_1",
              producedBy: "antigravity",
              producedModel: "gemini-4-hydrogen",
            },
            { type: "text", text: "flash done" },
          ],
        },
        { role: "user", content: [{ type: "text", text: "step 3 on deepseek" }] },
        {
          role: "assistant",
          producedBy: "deepseek",
          producedModel: "deepseek-v4-pro",
          content: [
            {
              type: "thinking",
              text: "ds thought",
              producedBy: "deepseek",
              producedModel: "deepseek-v4-pro",
            },
            { type: "tool_use", id: "call_ds", name: "read_file", input: { path: "b.ts" } },
          ],
        },
        {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_ds", content: "file b" }],
        },
        {
          role: "assistant",
          producedBy: "deepseek",
          producedModel: "deepseek-v4-pro",
          content: [{ type: "text", text: "deepseek done" }],
        },
        { role: "user", content: [{ type: "text", text: "step 4 back to carbon" }] },
      ];

      // 1. Request targeting gemini-4-hydrogen replaces carbon signatures with placeholder on tool call and omits foreign text signature
      const flashReq = translateRequestAntigravity(ctx("gemini-4-hydrogen"), multiTurn, tools) as {
        contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      };
      expect(flashReq.contents[1]?.parts[0]?.thoughtSignature).toBe(
        "skip_thought_signature_validator",
      );
      expect(flashReq.contents[2]?.role).toBe("model");
      expect(flashReq.contents[3]?.parts[0]?.thoughtSignature).toBeUndefined();
      expect(flashReq.contents[5]?.parts).toEqual([
        { text: "flash thought", thought: true },
        { text: "flash done", thoughtSignature: "sig_flash_1" },
      ]);

      // 2. Request targeting claude-sonnet-5-5 on Antigravity sends tool results as user and omits synthetic Gemini thoughtSignature
      const claudeReq = translateRequestAntigravity(ctx("claude-sonnet-5-5"), multiTurn, tools) as {
        contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
      };
      expect(claudeReq.contents[2]?.role).toBe("user");
      expect(claudeReq.contents[1]?.parts[0]?.thoughtSignature).toBeUndefined();

      // 3. Request returning to gemini-4-carbon restores carbon's own signatures and signs foreign tool calls with placeholder
      const carbonReq = translateRequestAntigravity(ctx("gemini-4-carbon"), multiTurn, tools) as {
        contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
        generationConfig: { thinkingConfig: Record<string, unknown> };
      };
      expect(carbonReq.generationConfig.thinkingConfig).toEqual({
        includeThoughts: true,
        thinkingLevel: "MEDIUM",
      });
      expect(carbonReq.contents[1]?.parts[0]?.thoughtSignature).toBe("sig_carbon_1");
      expect(carbonReq.contents[2]?.role).toBe("model");
      expect(carbonReq.contents[3]?.parts).toEqual([
        { text: "carbon reply thought", thought: true },
        { text: "carbon done", thoughtSignature: "sig_carbon_2" },
      ]);
      expect(carbonReq.contents[5]?.parts[0]?.thoughtSignature).toBeUndefined();
      expect(carbonReq.contents[7]?.parts[0]?.thoughtSignature).toBe(
        "skip_thought_signature_validator",
      );
      expect(carbonReq.contents[8]?.role).toBe("model");
    } finally {
      if (priorConfigDir === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
      else process.env.OTHERSIDE_CONFIG_DIR = priorConfigDir;
    }
  });
});
