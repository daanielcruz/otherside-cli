import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runWithPermissionResolver } from "@/engine/agents/agent-context.ts";
import { loadAndRegister } from "@/engine/agents/loader.ts";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { clearForkLifecyclesForTests } from "@/engine/background/subagents/lifecycle.ts";
import { clear as clearBackgroundTasks } from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { fingerprint } from "@/engine/providers/anthropic/_infra/fingerprint.ts";
import { _resetWireLatchesForTests } from "@/engine/providers/anthropic/_infra/wire-latches.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  assembleProviderTurn,
  clearAssembledTurn,
  setAssembledTurn,
} from "@/engine/translator/index.ts";
import generalPurpose from "@/harness/agents/generalist/AGENT.md" with { type: "text" };
import { makeQueue } from "@/harness/composer/queue.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runForkLoopExternal } from "../loop.ts";
import { resolveAllowSetForFork } from "../profile.ts";
import { buildForkSpec } from "../spawn.ts";
import type { ForkSpec } from "../types.ts";

const REPORT =
  "Checked the build script and the release target; both already run the tests first, so nothing needed to change.";
const EXTENDED_CACHE_TTL = "extended-cache-ttl-2025-04-11";

interface SentRequest {
  ctx: RequestContext;
  body: Record<string, unknown>;
  betas: string[];
}

const anthropic = (): Provider => {
  registerAllProviders();
  return providers.get("anthropic");
};

let workspace = "";
let savedAgents: agentRegistry.AgentRegistrySnapshot;
const sessions = new Set<string>();

beforeAll(() => {
  registerAllBuiltins();
  savedAgents = agentRegistry.snapshot();
  agentRegistry.clear();
  loadAndRegister("general-purpose", generalPurpose);
});

afterAll(() => agentRegistry.replaceSnapshot(savedAgents));

afterEach(() => {
  providers.removeOverride("anthropic");
  for (const sessionId of sessions) clearAssembledTurn(sessionId);
  sessions.clear();
  clearBackgroundTasks();
  clearForkLifecyclesForTests();
  if (workspace !== "") removeScratch(workspace);
  workspace = "";
});

function conversation(): Message[] {
  return [
    { role: "user", content: [{ type: "text", text: "Does the release run the tests first?" }] },
    {
      role: "assistant",
      content: [{ type: "text", text: "I'll check the build script and the release target." }],
    },
    { role: "user", content: [{ type: "text", text: "Yes, and look at both of them." }] },
  ];
}

/** The parent's answer to that request: the call that starts the agent. */
function spawningCall(name: string): Message {
  return {
    role: "assistant",
    content: [
      { type: "text", text: "Starting an agent on the release target." },
      { type: "tool_use", id: name, name: "Agent", input: { prompt: "Check the release target." } },
    ],
  };
}

function sessionContext(): RequestContext {
  workspace = mkdtempSync(join(tmpdir(), "fork-parent-prefix-"));
  const sessionId = `fork-parent-prefix-${crypto.randomUUID()}`;
  sessions.add(sessionId);
  return {
    provider: "anthropic",
    model: "claude-fable-5-2",
    effort: "high",
    permissionMode: "default",
    showThinkingSummaries: true,
    multiProvider: false,
    sessionId,
    cwd: workspace,
    agentic: true,
  };
}

/** The parent's last main request, built and remembered the way a main turn does. */
function parentRequest(provider: Provider, ctx: RequestContext): SentRequest {
  const turn = assembleProviderTurn({
    ctx,
    provider,
    messages: conversation(),
    injections: makeQueue(),
    config: DEFAULT_CONFIG,
    currentDate: "2026-07-12",
  });
  setAssembledTurn(ctx.sessionId, {
    harness: turn.harness,
    tools: turn.tools,
    route: { provider: ctx.provider, model: ctx.model },
  });
  const body = provider.translateRequest(ctx, turn.messages, turn.tools) as Record<string, unknown>;
  return { ctx, body, betas: fingerprint(ctx, body).betaHeaders ?? [] };
}

/** The real Anthropic provider, with the network replaced by a one-line answer. */
function capturingAnthropic(sent: SentRequest[]): void {
  const real = anthropic();
  providers.register({
    ...real,
    startStreamAttempt: (ctx, body) => {
      sent.push({
        ctx,
        body: body as Record<string, unknown>,
        betas: fingerprint(ctx, body).betaHeaders ?? [],
      });
      return {
        events: (async function* () {
          yield { kind: "message_start" as const };
          yield { kind: "text_delta" as const, text: REPORT };
          yield { kind: "message_stop" as const, stop_reason: "stop" };
        })(),
        abort: () => {},
      };
    },
  } as Provider);
}

function envelope(body: Record<string, unknown>): Record<string, unknown> {
  const { messages: _messages, metadata: _metadata, ...rest } = body;
  return rest;
}

function withoutCacheMarkers(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value), (key, field) =>
    key === "cache_control" ? undefined : field,
  );
}

// Built the way the Agent tool's two launches build them. The launches
// themselves are left out: sibling suites replace `fork/spawn.ts` process-wide.
function forkSpec(ctx: RequestContext, callId: string): ForkSpec {
  return buildForkSpec(
    { directive: "Check the release target.", parentToolCallId: callId },
    ctx,
    ctx.parentMessages ?? [],
  );
}

function generalPurposeSpec(ctx: RequestContext, callId: string): ForkSpec {
  const def = agentRegistry.get("general-purpose");
  if (def === undefined) throw new Error("general-purpose is not registered");
  const agentCtx: RequestContext = {
    ...ctx,
    suppressThinkingSummary: true,
    agentType: "general-purpose",
    agentTypeIsBuiltin: true,
  };
  return {
    ctx: agentCtx,
    name: def.name,
    body: def.body,
    allowSet: resolveAllowSetForFork(def, "subagent", agentCtx),
    prompt: "Check the release target.",
    parentToolCallId: callId,
    agentId: "general-purpose",
    allowNestedAgents: true,
  };
}

async function firstForkRequest(kind: "fork" | "general-purpose"): Promise<{
  parent: SentRequest;
  child: SentRequest;
}> {
  _resetWireLatchesForTests();
  const ctx = sessionContext();
  const parent = parentRequest(anthropic(), ctx);
  const sent: SentRequest[] = [];
  capturingAnthropic(sent);
  const callId = kind === "fork" ? "call-fork" : "call-agent";
  const callCtx: RequestContext = {
    ...ctx,
    parentMessages: [...conversation(), spawningCall(callId)],
  };
  const spec = kind === "fork" ? forkSpec(callCtx, callId) : generalPurposeSpec(callCtx, callId);
  const result = await runWithPermissionResolver(
    async () => "allow",
    () => runForkLoopExternal(spec),
  );
  expect(result.isError).toBe(false);
  const [child] = sent;
  if (child === undefined) throw new Error("the agent sent no request");
  return { parent, child };
}

describe("a fork's first request continues the parent's prefix", () => {
  test("opens with the parent's system prompt, on an agent's five-minute markers", async () => {
    const { parent, child } = await firstForkRequest("fork");
    expect(withoutCacheMarkers(child.body.system)).toEqual(withoutCacheMarkers(parent.body.system));
    expect(JSON.stringify(child.body.system)).not.toContain('"ttl":"1h"');
  });

  test("declares the parent's exact tools, in its order, with its descriptions", async () => {
    const { parent, child } = await firstForkRequest("fork");
    const names = (body: Record<string, unknown>): string[] =>
      (body.tools as { name: string }[]).map((tool) => tool.name);
    expect(names(child.body)).toEqual(names(parent.body));
    expect(names(parent.body)).toContain("ListAgents");
    expect(child.body.tools).toEqual(parent.body.tools);
  });

  test("goes out on the parent's thinking and effort, without the extended cache lifetime", async () => {
    const { parent, child } = await firstForkRequest("fork");
    expect(withoutCacheMarkers(envelope(child.body))).toEqual(
      withoutCacheMarkers(envelope(parent.body)),
    );
    expect(child.body.metadata).toEqual(parent.body.metadata);
    expect(parent.betas).toContain(EXTENDED_CACHE_TTL);
    expect(child.betas).toEqual(parent.betas.filter((beta) => beta !== EXTENDED_CACHE_TTL));
  });

  test("repeats the parent's messages and adds its own after them", async () => {
    const { parent, child } = await firstForkRequest("fork");
    const parentMessages = parent.body.messages as unknown[];
    const childMessages = child.body.messages as unknown[];
    expect(childMessages.length).toBeGreaterThan(parentMessages.length);
    expect(withoutCacheMarkers(childMessages.slice(0, parentMessages.length))).toEqual(
      withoutCacheMarkers(parentMessages),
    );
  });
});

describe("an agent started fresh keeps its own request", () => {
  test("its own system prompt, its own tools, the default cache lifetime", async () => {
    const { parent, child } = await firstForkRequest("general-purpose");
    expect(child.body.system).not.toEqual(parent.body.system);
    const names = (child.body.tools as { name: string }[]).map((tool) => tool.name);
    expect(names).not.toContain("ListAgents");
    expect(names).not.toContain("AskUserQuestion");
    expect(child.betas).not.toContain(EXTENDED_CACHE_TTL);
    expect(JSON.stringify(child.body)).not.toContain('"ttl":"1h"');
  });
});
