import { afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { loadAndRegister } from "@/engine/agents/loader.ts";
import type { SubagentDef } from "@/engine/agents/registry.ts";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { STRUCTURED_OUTPUT_FORCING_INSTRUCTION } from "@/engine/background/subagents/structured-output.ts";
import { applyTrailingCacheControl } from "@/engine/providers/anthropic/compose.ts";
import { translateRequestAnthropic } from "@/engine/providers/anthropic/translate.ts";
import * as providers from "@/engine/providers/registry.ts";
import { announceDeferredTool, clearDeferredAnnouncements } from "@/engine/tools/deferred.ts";
import { getBashPrompt } from "@/engine/tools/dynamic/Bash.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  clearAssembledTurn,
  providerToolDeclarations,
  sanitizeMessages,
  setAssembledTurn,
} from "@/engine/translator/index.ts";
import planAgent from "@/harness/agents/planner/AGENT.md" with { type: "text" };
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import { stripSystemReminderWrapper } from "@/harness/composer/reminder-wrapper.ts";
import { scratchpadDirFor, scratchpadSection } from "@/harness/routines/scratchpad.ts";
import { DEFAULT_CONFIG, type WorkflowSizeClass } from "@/kernel/config/config.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { announceForkAvailability } from "../compose.ts";
import { buildSubagentBaseDeclarations, withStructuredOutputDeclaration } from "../declarations.ts";
import { buildForkMessages } from "../messages.ts";
import { resolveAllowSetForFork, resolveWorkflowAgentProfile } from "../profile.ts";
import type { ForkSpec } from "../types.ts";

const ANTHROPIC_NAMED = [
  "Agent",
  "Bash",
  "Edit",
  "Read",
  "ReportFindings",
  "Skill",
  "ToolSearch",
  "DeferredToolPlaceholder",
  "Write",
];
const ANTHROPIC_FORK = [
  "Agent",
  "AskUserQuestion",
  "Bash",
  "Edit",
  "Read",
  "ReportFindings",
  "Skill",
  "ToolSearch",
  "Workflow",
  "DeferredToolPlaceholder",
  "Write",
];
const sessions = new Set<string>();

beforeAll(() => {
  registerAllBuiltins();
});

afterEach(() => {
  clearDeferredAnnouncements();
  for (const sessionId of sessions) clearAssembledTurn(sessionId);
  sessions.clear();
});

function context(provider: ProviderId, label: string, multiProvider = false): RequestContext {
  const sessionId = `subagent-declarations-${provider}-${label}`;
  sessions.add(sessionId);
  return {
    provider,
    model: provider === "anthropic" ? "claude-opus-5-5" : "gpt-6.1-terra",
    effort: null,
    permissionMode: "default",
    multiProvider,
    sessionId,
    cwd: process.cwd(),
  };
}

function spec(ctx: RequestContext, inheritParentTurn = false): ForkSpec {
  return {
    ctx,
    name: inheritParentTurn ? "fork" : "named",
    body: "test agent",
    allowSet: null,
    prompt: "test declarations",
    allowNestedAgents: true,
    ...(inheritParentTurn ? { inheritParentTurn: true } : {}),
  };
}

function wildcardAgentDef(): SubagentDef {
  return {
    id: "wildcard-test",
    name: "Wildcard Test",
    description: "test",
    body: "test",
    tools: { kind: "wildcard" },
    disallowedTools: null,
    model: {},
    background: false,
    scope: "builtin",
  };
}

function seedParent(
  ctx: RequestContext,
  workflowSizeGuideline?: WorkflowSizeClass,
): ReturnType<typeof providerToolDeclarations> {
  return seedParentWithConfig(ctx, {
    ...DEFAULT_CONFIG,
    enableWorkflows: true,
    ...(workflowSizeGuideline !== undefined ? { workflowSizeGuideline } : {}),
  });
}

function seedParentWithConfig(ctx: RequestContext, config: typeof DEFAULT_CONFIG) {
  const parentTools = providerToolDeclarations(providers.get(ctx.provider), config, {
    model: ctx.model,
  });
  parentTools.push({
    name: "TaskStop",
    description: "parent TaskStop",
    input_schema: { type: "object", properties: {} },
  });
  setAssembledTurn(ctx.sessionId, {
    harness: {} as ComposedHarness,
    tools: parentTools,
    route: { provider: ctx.provider, model: ctx.model },
  });
  return parentTools;
}

describe("subagent wire declarations", () => {
  test("an inherited fork does not gain Workflow without parent opt-in", () => {
    const ctx = context("anthropic", "fork-without-workflows");
    const parentTools = seedParentWithConfig(ctx, DEFAULT_CONFIG);
    const { declarations } = buildSubagentBaseDeclarations(spec(ctx, true), ctx);

    expect(parentTools.map((tool) => tool.name)).not.toContain("Workflow");
    expect(declarations).toEqual(parentTools);
  });

  test("wildcard async agents resolve to the async tool roster", () => {
    const ctx = context("anthropic", "wildcard-profile");
    const allowSet = resolveAllowSetForFork(wildcardAgentDef(), "subagent", ctx);

    expect(allowSet).toBeInstanceOf(Set);
    expect(allowSet.has("TaskStop")).toBe(true);
    expect(allowSet.has("TaskCreate")).toBe(false);
    expect(allowSet.has("TaskGet")).toBe(false);
    expect(allowSet.has("TaskList")).toBe(false);
    expect(allowSet.has("TaskUpdate")).toBe(false);
  });

  test("wildcard async requests omit non-async deferred tools after deferred activation", () => {
    const ctx = context("anthropic", "wildcard-loaded-task");
    const asyncSpec = {
      ...spec(ctx),
      allowSet: resolveAllowSetForFork(wildcardAgentDef(), "subagent", ctx),
    };
    const syncOnlyTools = ["CronCreate", "CronDelete", "CronList"];
    for (const name of syncOnlyTools) announceDeferredTool(name);

    const names = buildSubagentBaseDeclarations(asyncSpec, ctx).declarations.map(
      (declaration) => declaration.name,
    );
    for (const name of syncOnlyTools) expect(names).not.toContain(name);
  });

  test("bare workflow workers receive the synchronous tool roster without checklist tools", () => {
    const profile = resolveWorkflowAgentProfile(
      undefined,
      context("anthropic", "workflow-profile"),
    );
    if (!profile.ok) throw new Error(profile.error);

    expect(profile.allowSet).toBeInstanceOf(Set);
    expect(profile.allowSet?.has("TaskStop")).toBe(true);
    expect(profile.allowSet?.has("CronCreate")).toBe(true);
    expect(profile.allowSet?.has("TaskCreate")).toBe(false);
    expect(profile.allowSet?.has("TaskGet")).toBe(false);
    expect(profile.allowSet?.has("TaskList")).toBe(false);
    expect(profile.allowSet?.has("TaskUpdate")).toBe(false);
  });

  test("named Anthropic subagents use the lean base pack with dynamic descriptions", () => {
    const ctx = context("anthropic", "named");
    const { declarations } = buildSubagentBaseDeclarations(spec(ctx), ctx);

    expect(declarations.map((declaration) => declaration.name)).toEqual(ANTHROPIC_NAMED);
    expect(declarations.some((declaration) => declaration.name.startsWith("Task"))).toBe(false);

    const bash = declarations.find((declaration) => declaration.name === "Bash");
    expect(bash?.description).toBe(getBashPrompt({ lean: true }));
    expect(bash?.description.length).toBeGreaterThan(0);

    const agent = declarations.find((declaration) => declaration.name === "Agent");
    expect(agent?.description).not.toContain("## When to fork");
    expect(agent?.description).not.toContain("Don't peek");
    expect(
      declarations.find((declaration) => declaration.name === "DeferredToolPlaceholder"),
    ).toEqual({
      name: "DeferredToolPlaceholder",
      description:
        "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
      input_schema: { type: "object", properties: {} },
      defer_loading: true,
    });
  });

  test("named Agent declarations expose only the fields the Multi-provider state allows", () => {
    const cases = [
      { multiProvider: false, present: ["model"], absent: ["provider"] },
      { multiProvider: true, present: ["provider", "model"], absent: [] },
    ];

    for (const { multiProvider, present, absent } of cases) {
      const ctx = context("anthropic", `named-${multiProvider}`, multiProvider);
      const agent = buildSubagentBaseDeclarations(spec(ctx), ctx).declarations.find(
        (declaration) => declaration.name === "Agent",
      );
      expect(agent).toBeDefined();
      const properties = (agent?.input_schema.properties ?? {}) as Record<string, unknown>;
      for (const field of present) expect(properties).toHaveProperty(field);
      for (const field of absent) expect(properties).not.toHaveProperty(field);

      if (!multiProvider) {
        const model = properties.model as { description?: string } | undefined;
        expect(model?.description).toContain("current provider");
        expect(model?.description).not.toContain("ANOTHER provider");
        expect(model?.description).not.toContain("provider together with model");
      }
    }
  });

  test("injects StructuredOutput only for a request with an output schema", () => {
    const ctx = context("anthropic", "named-structured-output");
    const base = buildSubagentBaseDeclarations(spec(ctx), ctx).declarations;
    expect(base.some((declaration) => declaration.name === "StructuredOutput")).toBe(false);

    const outputSchema = {
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    };
    const injected = withStructuredOutputDeclaration(base, outputSchema);
    expect(injected.at(-1)).toEqual(
      expect.objectContaining({
        name: "StructuredOutput",
        input_schema: outputSchema,
      }),
    );
  });

  test("named subagent folds notes and environment without a deferred announcement", () => {
    const ctx = context("anthropic", "named-reminder");
    const namedSpec = spec(ctx);

    const messages = buildForkMessages(ctx, namedSpec.name, namedSpec.body, namedSpec.prompt);
    const blocks = messages[0]?.content.filter((block) => block.type === "text") ?? [];
    const folded = blocks.at(-1)?.text ?? "";

    expect(folded).toContain("Notes:");
    expect(folded).toContain("<env>");
    expect(folded).toContain("Working directory:");
    expect(folded).toContain(scratchpadSection(scratchpadDirFor(ctx.cwd, ctx.sessionId)));
    expect(folded.match(/Scratchpad directory:/g)).toHaveLength(1);
    expect(folded).not.toContain("# Scratchpad Directory");
    expect(folded).not.toContain("The following deferred tools are now available via ToolSearch");
    expect(
      messages[0]?.content.map((b) => (b.type === "text" ? b.text : "")).join("\n"),
    ).not.toContain("<system-reminder>");
  });

  test("named subagents declare a deferred tool after ToolSearch announces it", () => {
    const ctx = context("anthropic", "named-loaded-deferred");
    const namedSpec = spec(ctx);

    expect(buildSubagentBaseDeclarations(namedSpec, ctx).declarations).not.toContainEqual(
      expect.objectContaining({ name: "SendMessage" }),
    );
    announceDeferredTool("SendMessage");
    expect(buildSubagentBaseDeclarations(namedSpec, ctx).declarations).toContainEqual(
      expect.objectContaining({ name: "SendMessage" }),
    );
  });

  test("named non-Anthropic subagents omit only the deferred placeholder", () => {
    const ctx = context("codex", "named");
    const { declarations } = buildSubagentBaseDeclarations(spec(ctx), ctx);

    expect(declarations.map((declaration) => declaration.name)).toEqual(
      ANTHROPIC_NAMED.filter((name) => name !== "DeferredToolPlaceholder"),
    );
  });

  test("inherited Anthropic forks declare the parent's tools as the parent sent them", () => {
    const ctx = context("anthropic", "fork");
    const parentTools = seedParent(ctx);

    const { declarations } = buildSubagentBaseDeclarations(spec(ctx, true), ctx);

    expect(declarations).toEqual(parentTools);
    for (const [index, declaration] of declarations.entries()) {
      expect(declaration).toBe(parentTools[index]!);
    }
    const names = declarations.map((declaration) => declaration.name);
    for (const name of ANTHROPIC_FORK) expect(names).toContain(name);
    // Declared so the prefix matches; the fork is refused them when it calls one.
    expect(names).toContain("ListAgents");
    expect(names).toContain("TaskStop");
    const forkAgent = declarations.find((declaration) => declaration.name === "Agent");
    expect(forkAgent?.description).toContain("## When to fork");
    expect(forkAgent?.description).toContain("Don't peek");
  });

  test("inherited forks add only what they load themselves, after the parent's tools", () => {
    const ctx = { ...context("anthropic", "fork-own-load"), agentOwnerId: "fork-own-load" };
    const parentTools = seedParent(ctx);
    announceDeferredTool("WebFetch");
    expect(buildSubagentBaseDeclarations(spec(ctx, true), ctx).declarations).toEqual(parentTools);

    announceDeferredTool("WebFetch", "fork-own-load");
    const { declarations } = buildSubagentBaseDeclarations(spec(ctx, true), ctx);
    expect(declarations.slice(0, parentTools.length)).toEqual(parentTools);
    expect(declarations.slice(parentTools.length).map((declaration) => declaration.name)).toEqual([
      "WebFetch",
    ]);
  });

  test("inherited forks retain Workflow-only size guidance from the current parent turn", () => {
    const ctx = context("anthropic", "fork-workflow-size");
    const parentTools = seedParent(ctx, "small");
    const parentWorkflow = parentTools.find((declaration) => declaration.name === "Workflow");
    const parentAgent = parentTools.find((declaration) => declaration.name === "Agent");

    const { declarations } = buildSubagentBaseDeclarations(spec(ctx, true), ctx);
    const workflow = declarations.find((declaration) => declaration.name === "Workflow");
    const agent = declarations.find((declaration) => declaration.name === "Agent");

    expect(workflow).toBe(parentWorkflow);
    expect(workflow?.description).toContain(
      "A workflow size guideline is configured for this session: small",
    );
    expect(agent).toBe(parentAgent);
    expect(agent?.description).not.toContain("workflow size guideline");
  });

  test("inherited non-Anthropic forks declare the parent's tools, without a placeholder", () => {
    const ctx = context("codex", "fork");
    const parentTools = seedParent(ctx);
    const { declarations } = buildSubagentBaseDeclarations(spec(ctx, true), ctx);

    expect(declarations).toEqual(parentTools);
    expect(declarations.map((declaration) => declaration.name)).not.toContain(
      "DeferredToolPlaceholder",
    );
  });

  // Live failure regression: the parent session loaded a fork-disallowed tool
  // via ToolSearch (a tool_reference landed in its transcript), then spawned a
  // context-inheriting fork. The fork never declares it — the outgoing fork
  // request body must therefore not carry the inherited tool_reference or the
  // provider rejects it at pre-flight ("Tool reference '…' not found in
  // available tools").
  test("inherited fork request drops tool references to tools the fork does not declare", () => {
    const ctx = context("anthropic", "fork-undeclared-reference");
    seedParent(ctx);
    announceDeferredTool("WaitForMcpServers");
    announceDeferredTool("EnterWorktree");

    const { declarations } = buildSubagentBaseDeclarations(spec(ctx, true), ctx);
    const declaredNames = new Set(declarations.map((declaration) => declaration.name));
    expect(declaredNames.has("WaitForMcpServers")).toBe(false);

    const inherited: Message[] = [
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "search-1", name: "ToolSearch", input: {} }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "search-1",
            content: [
              { type: "tool_reference", tool_name: "WaitForMcpServers" },
              { type: "tool_reference", tool_name: "EnterWorktree" },
            ],
          },
        ],
      },
    ];
    // Same sanitize call the fork loop makes for the outgoing request body.
    const outgoing = sanitizeMessages(inherited, {
      preserveToolReferences: true,
      declaredToolNames: declaredNames,
    });
    const referenced = outgoing.flatMap((message) =>
      message.content.flatMap((block) =>
        block.type === "tool_result" && Array.isArray(block.content)
          ? block.content.filter((part) => part.type === "tool_reference")
          : [],
      ),
    );
    for (const reference of referenced) {
      expect(declaredNames.has(reference.tool_name)).toBe(true);
    }
    expect(referenced.some((reference) => reference.tool_name === "WaitForMcpServers")).toBe(false);
  });
});

describe("fork availability announcement", () => {
  function opening(): Message[] {
    return [
      { role: "system", content: [{ type: "text", text: "agent system" }] },
      { role: "user", content: [{ type: "text", text: "do the task" }] },
    ];
  }

  test("announces what the agent can load at the end of its opening turn on anthropic", () => {
    const ctx = context("anthropic", "reminder-anthropic");
    const forkSpec = spec(ctx);
    const { declarations } = buildSubagentBaseDeclarations(forkSpec, ctx);
    const fork = opening();
    expect(announceForkAvailability(fork, ctx, forkSpec, declarations)).not.toBeNull();
    expect(fork.map((m) => m.role)).toEqual(["system", "user"]);
    const tail = fork[1]!.content.at(-1)!;
    const text = tail.type === "text" ? tail.text : "";
    expect(
      text.startsWith("<system-reminder>\nThe following deferred tools are now available"),
    ).toBe(true);
    expect(tail.type === "text" && tail.reminder_type).toBe("availability_notice");
    // Announced names exclude the declared roster.
    const listed = text.split("\n");
    for (const declaration of declarations) expect(listed).not.toContain(declaration.name);
    expect(listed).toContain("WebFetch");
  });

  test("announces in the same place on providers without promotion", () => {
    const ctx = context("codex", "reminder-user-block");
    const forkSpec = spec(ctx);
    const { declarations } = buildSubagentBaseDeclarations(forkSpec, ctx);
    const fork = opening();
    announceForkAvailability(fork, ctx, forkSpec, declarations);
    expect(fork.map((m) => m.role)).toEqual(["system", "user"]);
    const blocks = fork[1]!.content;
    expect(blocks).toHaveLength(2);
    const tail = blocks[1]!;
    expect(tail.type === "text" && tail.text.startsWith("<system-reminder>")).toBe(true);
    expect(tail.type === "text" && tail.text).toContain("deferred tools");
    expect(tail.type === "text" && tail.text).not.toContain("also declared");
  });

  test("a second round with the same set announces nothing", () => {
    const ctx = context("codex", "reminder-stable");
    const forkSpec = spec(ctx);
    const { declarations } = buildSubagentBaseDeclarations(forkSpec, ctx);
    const fork = opening();
    announceForkAvailability(fork, ctx, forkSpec, declarations);
    const before = structuredClone(fork);
    expect(announceForkAvailability(fork, ctx, forkSpec, declarations)).toBeNull();
    expect(fork).toEqual(before);
  });

  test("an agent without ToolSearch is told of nothing it could not load", () => {
    const ctx = context("codex", "reminder-no-search");
    const forkSpec: ForkSpec = { ...spec(ctx), allowSet: new Set(["Read", "Bash"]) };
    const { declarations } = buildSubagentBaseDeclarations(forkSpec, ctx);
    expect(declarations.map((declaration) => declaration.name)).not.toContain("ToolSearch");
    const fork = opening();
    expect(announceForkAvailability(fork, ctx, forkSpec, declarations)).toBeNull();
    expect(fork).toEqual(opening());
  });

  test("announces only what the agent's own allow set lets it load", () => {
    const ctx = context("codex", "reminder-allow-set");
    const forkSpec: ForkSpec = {
      ...spec(ctx),
      allowSet: new Set(["Read", "ToolSearch", "WebFetch"]),
    };
    const { declarations } = buildSubagentBaseDeclarations(forkSpec, ctx);
    const fork = opening();
    const notice = announceForkAvailability(fork, ctx, forkSpec, declarations);
    expect(notice?.builtinTools?.added).toEqual(["WebFetch"]);
    expect(notice?.connectingServers).toBeUndefined();
    expect(notice?.instructions).toBeUndefined();
  });

  test("zai is told only what it can load, never its declared roster", () => {
    const ctx = { ...context("zai", "reminder-declared"), model: "glm-5.3" };
    const forkSpec = spec(ctx);
    const { declarations } = buildSubagentBaseDeclarations(forkSpec, ctx);
    const fork = opening();
    announceForkAvailability(fork, ctx, forkSpec, declarations);
    const tail = fork[1]!.content.at(-1)!;
    const text = tail.type === "text" ? tail.text : "";
    expect(text).not.toContain("also declared");
    const listed = text.split("\n");
    expect(listed).not.toContain("Read");
    expect(listed).toContain("WebFetch");
  });
});

describe("structured workflow chair requests", () => {
  let savedAgents: agentRegistry.AgentRegistrySnapshot;
  beforeEach(() => {
    savedAgents = agentRegistry.snapshot();
    loadAndRegister("plan", planAgent);
  });
  afterEach(() => agentRegistry.replaceSnapshot(savedAgents));

  const schema = {
    type: "object",
    required: ["recommendation", "confidence", "consensus", "disagreements"],
    properties: {
      recommendation: { type: "string" },
      confidence: {
        type: "object",
        required: ["level", "why"],
        properties: { level: { enum: ["high", "medium", "low"] }, why: { type: "string" } },
      },
      consensus: { type: "array", items: { type: "string" } },
      disagreements: {
        type: "array",
        items: {
          type: "object",
          properties: { point: { type: "string" }, assessment: { type: "string" } },
        },
      },
    },
  };
  const prompt = [
    "You are the Chair. Weigh evidence and keep disagreements visible.",
    "## Question\nIs the migration safe?",
    "## Final answers (after rebuttal)",
    "### Answer A\nUse a staged backfill. Evidence: src/schema.ts:10.",
    "### Answer B\nCheck concurrent writes. Evidence: src/write.ts:20.",
    "## Skeptic\nNeither answer has checked locking under load.",
  ].join("\n\n");
  type WireBody = {
    system: { type: string; text: string }[];
    messages: { role: string; content: string | { type: string; text?: string }[] }[];
    tools: { name: string; input_schema: unknown }[];
  };
  const cases = ["claude-opus-5-5", "claude-opus-4-8"].flatMap((model) =>
    [true, false].flatMap((schemaRequired) =>
      ["plan", undefined].map((agentType) => ({
        model,
        schemaRequired,
        agentType,
        agentTypeLabel: agentType ?? "default",
      })),
    ),
  );

  test.each(
    cases,
  )("$model chair: schema=$schemaRequired, agentType=$agentTypeLabel keeps every instruction", ({
    model,
    schemaRequired,
    agentType,
  }) => {
    const ctx: RequestContext = {
      ...context("anthropic", `chair-${model}-${schemaRequired}-${agentType}`),
      model,
      agentOwnerId: "chair-fixture",
      parentThreadId: "chair-parent",
      suppressThinkingSummary: true,
    };
    seedParent(ctx);
    const profile = resolveWorkflowAgentProfile(agentType, ctx);
    if (!profile.ok) throw new Error(profile.error);
    const chairSpec: ForkSpec = {
      ctx,
      name: agentType ?? "workflow-agent",
      body: profile.body,
      allowSet: profile.allowSet,
      extraDeclarations: profile.extraDeclarations,
      prompt,
      ...(schemaRequired ? { outputSchema: schema } : {}),
    };
    const { parentTurn, declarations: base } = buildSubagentBaseDeclarations(chairSpec, ctx);
    expect(parentTurn).toBeUndefined();
    const declarations = schemaRequired ? withStructuredOutputDeclaration(base, schema) : base;
    const messages = buildForkMessages(ctx, chairSpec.name, chairSpec.body, prompt);
    announceForkAvailability(messages, ctx, chairSpec, declarations);
    if (schemaRequired) {
      messages.push({
        role: "user",
        content: [{ type: "text", text: STRUCTURED_OUTPUT_FORCING_INSTRUCTION }],
      });
    }
    // The notice joins the opening user turn, ahead of the structured-output instruction.
    expect(messages.map((message) => message.role)).toEqual(
      schemaRequired ? ["system", "user", "user"] : ["system", "user"],
    );
    const snapshot = structuredClone(messages);
    const body = translateRequestAnthropic(
      ctx,
      applyTrailingCacheControl(messages),
      declarations,
    ) as WireBody;
    // The notice reads as a system message after the opening turn; one that a
    // structured-output instruction follows folds back into that turn, wrapped.
    expect(body.messages.map((message) => message.role)).toEqual(
      schemaRequired ? ["user"] : ["user", "system"],
    );
    const wireText = body.messages
      .map((message) =>
        typeof message.content === "string"
          ? message.content
          : message.content.map((block) => block.text ?? "").join("\n"),
      )
      .join("\n");
    for (const message of messages.slice(1)) {
      for (const block of message.content) {
        if (block.type === "text") {
          expect(wireText.split(stripSystemReminderWrapper(block.text))).toHaveLength(2);
        }
      }
    }
    expect(wireText.indexOf(prompt)).toBeLessThan(wireText.indexOf("The following deferred tools"));
    if (schemaRequired) {
      expect(wireText).toContain("<system-reminder>\nThe following deferred tools");
      expect(wireText.indexOf("The following deferred tools")).toBeLessThan(
        wireText.indexOf(STRUCTURED_OUTPUT_FORCING_INSTRUCTION),
      );
      expect(body.tools.find((tool) => tool.name === "StructuredOutput")?.input_schema).toEqual(
        schema,
      );
    } else {
      expect(wireText).not.toContain(STRUCTURED_OUTPUT_FORCING_INSTRUCTION);
      expect(body.tools.some((tool) => tool.name === "StructuredOutput")).toBe(false);
    }
    expect(body.system.map((block) => block.text).join("\n")).toContain(
      agentType === "plan"
        ? "software architect and planning specialist"
        : "You are a workflow subagent.",
    );
    expect(messages).toEqual(snapshot);
  });
});
