import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentPermissionMode, type PermissionResolver } from "@/engine/agents/agent-context.ts";
import { clear as clearInboxes } from "@/engine/agents/inbox.ts";
import {
  clearForkLifecyclesForTests,
  resolveForkProfileForResume,
} from "@/engine/background/subagents/lifecycle.ts";
import { mergeResumedMessages } from "@/engine/background/subagents/resume-messages.ts";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import * as providers from "@/engine/providers/registry.ts";
import { commandForkPrompt } from "@/engine/session/command-invocation.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  type AssembledTurnSnapshot,
  clearAssembledTurn,
  type ProviderToolDeclaration,
  sanitizeMessages,
  setAssembledTurn,
} from "@/engine/translator/index.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { SKILL_FORK_PLACEHOLDER_RESULT } from "../builder.ts";
import {
  readDurableForkSpec,
  serializeDurableForkSpec,
  writeDurableForkSpec,
} from "../durable-spec.ts";
import { buildSkillForkSpec, dispatchSkillFork } from "../spawn.ts";
import type { SkillForkInvocation } from "../types.ts";

const INSTRUCTIONS = "Consolidate what this session settled into the memory files.";
const REPORT =
  "Consolidated two memories from the session's corrections and pruned one stale entry; the index was updated and stays under its line limit.";
const allow: PermissionResolver = async () => "allow";
const sessions = new Set<string>();

beforeAll(() => {
  registerAllBuiltins();
});

afterEach(() => {
  for (const sessionId of sessions) clearAssembledTurn(sessionId);
  sessions.clear();
  clearInboxes();
  clearBackgroundTasks();
  clearForkLifecyclesForTests();
});

function text(value: string): ContentBlock {
  return { type: "text", text: value };
}

function conversation(): Message[] {
  return [
    { role: "user", content: [text("Rename the flag to keepOpen.")] },
    { role: "assistant", content: [text("Renamed it to keepAlive.")] },
    { role: "user", content: [text("No: keepOpen, as I said. Never keepAlive.")] },
    { role: "assistant", content: [text("Renamed it to keepOpen.")] },
  ];
}

function sessionContext(provider: ProviderId, cwd = "/workspace/fixture"): RequestContext {
  const sessionId = `skill-fork-start-${crypto.randomUUID()}`;
  sessions.add(sessionId);
  return {
    provider,
    model: "fixture-model",
    effort: null,
    permissionMode: "accept-edits",
    sessionId,
    cwd,
    originalCwd: cwd,
  };
}

function invocation(over: Partial<SkillForkInvocation> = {}): SkillForkInvocation {
  return {
    ctx: sessionContext("fixture-provider" as ProviderId),
    name: "dream",
    body: INSTRUCTIONS,
    args: "",
    forkStart: "conversation",
    conversation: conversation(),
    permissionResolver: allow,
    ...over,
  };
}

function textOf(message: Message | undefined): string {
  return (message?.content ?? [])
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

describe("a skill whose fork starts from the conversation", () => {
  test("carries the conversation, then one user message with the command and its instructions", () => {
    const args = invocation();
    const spec = buildSkillForkSpec(args);

    const initial = spec.initialMessages ?? [];
    expect(initial.slice(0, -1)).toEqual(conversation());
    const last = initial.at(-1);
    expect(last?.role).toBe("user");
    expect(textOf(last)).toContain(`<command-name>dream</command-name>\n${INSTRUCTIONS}`);
    expect(spec.prompt).toBe(`<command-name>dream</command-name>\n${INSTRUCTIONS}`);
  });

  test("runs on the parent's system prompt with a skill agent's tools to call, no body", () => {
    const spec = buildSkillForkSpec(invocation());

    expect(spec.inheritParentTurn).toBe(true);
    expect(spec.allowSet?.has("Read")).toBe(true);
    expect(spec.allowSet?.has("Agent")).toBe(false);
    expect(spec.body).toBe("");
    expect(spec.name).toBe("dream");
    expect(spec.agentId).toBe("dream");
  });

  test("follows the session's live permission mode and lets its asks reach the user", () => {
    const ctx = { ...sessionContext("fixture-provider" as ProviderId), permissionMode: "yolo" };
    const spec = buildSkillForkSpec(invocation({ ctx: ctx as RequestContext }));

    expect(spec.permissionMode).toBeUndefined();
    expect(spec.permissionModeIsDefinitionPinned).toBeUndefined();
    expect(spec.shouldAvoidPermissionPrompts).toBeUndefined();
    // Main leaves yolo for default mid-run: the fork's calls are judged as main's are.
    const scope = {
      agentId: "dream",
      depth: 1,
      parentSessionId: ctx.sessionId,
      agentType: "subagent" as const,
      subagentName: "dream",
      ...(spec.permissionMode !== undefined ? { permissionModeOverride: spec.permissionMode } : {}),
    };
    expect(agentPermissionMode("default", scope)).toBe("default");
  });

  test("carries the arguments in the command line it ends with", () => {
    const spec = buildSkillForkSpec(invocation({ args: "only feedback" }));

    expect(textOf(spec.initialMessages?.at(-1))).toContain(
      `<command-name>dream</command-name>\n<command-args>only feedback</command-args>\n${INSTRUCTIONS}`,
    );
  });

  test("owns its copy: a later change to the conversation does not reach it", () => {
    const carried = conversation();
    const spec = buildSkillForkSpec(invocation({ conversation: carried }));
    carried.push({ role: "user", content: [text("a later turn")] });
    const first = carried[0];
    if (first) first.content = [text("rewritten")];

    expect(spec.initialMessages?.slice(0, -1)).toEqual(conversation());
  });

  test("run by the model mid-turn, answers the call still open with a placeholder result", () => {
    const openCall: Message = {
      role: "assistant",
      content: [
        text("Consolidating memories now."),
        { type: "tool_use", id: "call-skill", name: "Skill", input: { skill: "dream" } },
      ],
    };
    const asked: Message = { role: "user", content: [text("Remember that, then go on.")] };
    const spec = buildSkillForkSpec(
      invocation({ conversation: [...conversation(), asked, openCall] }),
    );
    const initial = spec.initialMessages ?? [];
    const last = initial.at(-1);

    expect(initial.at(-2)).toEqual(openCall);
    expect(last?.content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "call-skill",
      content: SKILL_FORK_PLACEHOLDER_RESULT,
    });
    expect(SKILL_FORK_PLACEHOLDER_RESULT).not.toContain("background");
    expect(last?.content.slice(1).every((block) => block.type === "text")).toBe(true);
    // Already paired: the repair every request goes through leaves it as it is.
    expect(sanitizeMessages(initial)).toEqual(initial);
  });
});

describe("a skill that starts from its instructions", () => {
  test("without the key, starts as before: its instructions as the system body, the command as its prompt", () => {
    const ctx = sessionContext("fixture-provider" as ProviderId);
    const spec = buildSkillForkSpec(invocation({ ctx, forkStart: undefined }));

    expect(spec.initialMessages).toBeUndefined();
    expect(spec.inheritParentTurn).toBeUndefined();
    expect(spec.body).toBe(INSTRUCTIONS);
    expect(spec.prompt).toBe(commandForkPrompt({ name: "dream", args: "" }));
    expect(spec.allowSet).toBeInstanceOf(Set);
    expect(spec.allowSet?.size).toBeGreaterThan(0);
    expect(spec.permissionMode).toBeUndefined();
  });

  test("with the key but no turn to carry, falls back to its instructions alone", () => {
    for (const carried of [[], [{ role: "assistant", content: [text("hello")] }] as Message[]]) {
      const spec = buildSkillForkSpec(invocation({ conversation: carried }));

      expect(spec.initialMessages).toBeUndefined();
      expect(spec.body).toBe(INSTRUCTIONS);
      expect(spec.prompt).toBe(commandForkPrompt({ name: "dream", args: "" }));
    }
  });

  test("with the key but no conversation handed over, falls back the same way", () => {
    const { conversation: _none, ...withoutConversation } = invocation();
    const spec = buildSkillForkSpec(withoutConversation);

    expect(spec.inheritParentTurn).toBeUndefined();
    expect(spec.body).toBe(INSTRUCTIONS);
  });
});

interface CapturedRequest {
  harness: ComposedHarness | undefined;
  messages: Message[];
  tools: ProviderToolDeclaration[];
}

function registerCapturingProvider(
  id: ProviderId,
  requests: CapturedRequest[],
  firstCalls: readonly { id: string; name: string; input: unknown }[] = [],
): void {
  let composedHarness: ComposedHarness | undefined;
  const provider = {
    id,
    deferredOverrides: () => ({
      excludeFromCatalog: [],
      alwaysDeclare: [],
      emitDeferredReminder: false,
    }),
    composeMessages: (harness: ComposedHarness, history: Message[]) => {
      composedHarness = harness;
      return history;
    },
    translateRequest: (_ctx: RequestContext, messages: Message[], tools: unknown[]) => {
      requests.push({
        harness: composedHarness,
        messages: structuredClone(messages),
        tools: tools as ProviderToolDeclaration[],
      });
      return {};
    },
    startStreamAttempt: () => ({
      events: (async function* () {
        if (requests.length === 1 && firstCalls.length > 0) {
          for (const call of firstCalls) yield { kind: "tool_call_complete" as const, ...call };
          yield { kind: "message_stop" as const, stop_reason: "tool_calls" };
          return;
        }
        yield { kind: "text_delta" as const, text: REPORT };
        yield { kind: "message_stop" as const, stop_reason: "stop" };
      })(),
      abort: () => {},
    }),
    recoverableError: () => ({ kind: "fail", reason: "fixture" }),
  } as unknown as Provider;
  providers.register(provider);
}

function parentTurn(ctx: RequestContext): AssembledTurnSnapshot {
  const declaration = (name: string): ProviderToolDeclaration => ({
    name,
    description: `the session's own ${name}`,
    input_schema: { type: "object", properties: {} },
  });
  return {
    harness: {
      layers: [{ name: "session", body: "the session's system prompt" }],
      combined: "the session's system prompt",
      systemBlocks: [{ text: "the session's system prompt" }],
      userPrepend: [],
      midSystemPromotion: "off",
    },
    tools: ["Agent", "Bash", "Edit", "Read", "Skill", "Write"].map(declaration),
    route: { provider: ctx.provider, model: ctx.model },
  };
}

describe("the first request of a skill that starts from the conversation", () => {
  test("is the session's prompt and tools, its messages, then the instructions once at the end", async () => {
    const providerId = `skill-fork-start-${crypto.randomUUID()}` as ProviderId;
    const requests: CapturedRequest[] = [];
    registerCapturingProvider(providerId, requests);
    try {
      const ctx = sessionContext(providerId, mkdtempSync(join(tmpdir(), "skill-fork-start-")));
      const parent = parentTurn(ctx);
      setAssembledTurn(ctx.sessionId, parent);

      const result = await dispatchSkillFork(invocation({ ctx }));

      expect(result).toMatchObject({ isError: false, output: REPORT });
      const [first] = requests;
      if (first === undefined) throw new Error("the fork sent no request");
      expect(first.harness).toBe(parent.harness);
      expect(first.tools.length).toBeGreaterThan(0);
      for (const tool of first.tools) expect(parent.tools).toContain(tool);
      expect(first.messages.slice(0, conversation().length)).toEqual(conversation());
      expect(first.messages.some((message) => message.role === "system")).toBe(false);
      const carrying = first.messages.filter((message) => textOf(message).includes(INSTRUCTIONS));
      expect(carrying).toEqual([first.messages.at(-1) as Message]);
      expect(textOf(first.messages.at(-1)).split(INSTRUCTIONS)).toHaveLength(2);
    } finally {
      providers.removeOverride(providerId);
    }
  });

  test("declares the session's tools but refuses the call of one a skill's agent cannot make", async () => {
    const providerId = `skill-fork-start-${crypto.randomUUID()}` as ProviderId;
    const requests: CapturedRequest[] = [];
    registerCapturingProvider(providerId, requests, [
      { id: "spawn", name: "Agent", input: { prompt: "<task>", description: "<task>" } },
    ]);
    try {
      const ctx = sessionContext(providerId, mkdtempSync(join(tmpdir(), "skill-fork-start-")));
      setAssembledTurn(ctx.sessionId, parentTurn(ctx));

      const result = await dispatchSkillFork(invocation({ ctx }));

      expect(result).toMatchObject({ isError: false, output: REPORT });
      expect(requests[0]?.tools.map((tool) => tool.name)).toContain("Agent");
      const answered = requests[1]?.messages.flatMap((message) => message.content) ?? [];
      expect(answered.find((block) => block.type === "tool_result")).toMatchObject({
        tool_use_id: "spawn",
        is_error: true,
        content: expect.stringContaining("tool Agent not allowed for dream"),
      });
    } finally {
      providers.removeOverride(providerId);
    }
  });

  test("without the key, builds its own system prompt from the instructions", async () => {
    const providerId = `skill-fork-start-${crypto.randomUUID()}` as ProviderId;
    const requests: CapturedRequest[] = [];
    registerCapturingProvider(providerId, requests);
    try {
      const ctx = sessionContext(providerId, mkdtempSync(join(tmpdir(), "skill-fork-start-")));
      setAssembledTurn(ctx.sessionId, parentTurn(ctx));

      await dispatchSkillFork(invocation({ ctx, forkStart: undefined }));

      const [first] = requests;
      if (first === undefined) throw new Error("the fork sent no request");
      expect(first.harness).toBeUndefined();
      expect(first.messages[0]?.role).toBe("system");
      expect(textOf(first.messages[0])).toContain(INSTRUCTIONS);
      expect(first.messages.some((message) => textOf(message).includes("keepOpen"))).toBe(false);
    } finally {
      providers.removeOverride(providerId);
    }
  });
});

describe("resuming a skill that started from the conversation", () => {
  test("rebuilds it from its sidecar as a fork of the conversation, with the messages it started from", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "skill-fork-start-durable-"));
    const ctx = sessionContext("fixture-provider" as ProviderId, cwd);
    const forkId = "skill-fork-durable";
    const spec = buildSkillForkSpec(invocation({ ctx, forkId }));
    const ref = { cwd, sessionId: ctx.sessionId, forkId };
    await writeDurableForkSpec(ref, serializeDurableForkSpec(spec, forkId, spec.ctx));

    const durable = await readDurableForkSpec(ref);
    expect(durable).toMatchObject({ kind: "fork", agentId: "dream" });
    expect(durable?.allowSet).not.toContain("Agent");
    expect(durable?.body).toBeUndefined();

    const resolved = await resolveForkProfileForResume(forkId, {
      ...ctx,
      permissionMode: "default",
    });
    if (!resolved.ok) throw new Error(resolved.reason);
    const { profile } = resolved;
    expect(profile.spec).toMatchObject({ inheritParentTurn: true, body: "" });
    expect(profile.spec.allowSet).toEqual(spec.allowSet);
    expect(profile.ctx.permissionMode).toBe("default");
    expect(profile.baseMessages).toEqual(spec.initialMessages);

    const resumed = mergeResumedMessages({
      ...(profile.baseMessages !== undefined ? { baseMessages: profile.baseMessages } : {}),
      history: [
        { role: "user", content: [text(spec.prompt)] },
        { role: "assistant", content: [text(REPORT)] },
      ],
      steers: [],
      prompt: "Also prune the oldest entry.",
    });
    expect(resumed.slice(0, conversation().length)).toEqual(conversation());
    expect(textOf(resumed.at(-3))).toContain(INSTRUCTIONS);
    expect(textOf(resumed.at(-2))).toBe(REPORT);
    expect(textOf(resumed.at(-1))).toBe("Also prune the oldest entry.");
  });
});
