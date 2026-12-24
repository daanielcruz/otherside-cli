import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  completeTask,
  removeTask,
  resetEmitThrottleForTests,
  startTask,
} from "@/engine/background/tasks/background.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  stopUsageSweepTimerForTests,
} from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { getRuntimeKind, setRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runForkLoopExternal } from "../fork/loop.ts";
import { clearForkLifecyclesForTests } from "../lifecycle.ts";

registerAllProviders();

const ROUTE = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const realProvider = providers.get(ROUTE.provider);
const runtimeBefore = getRuntimeKind();
let workspace: string;
const startedTasks: string[] = [];

type ProviderAnswer = () => AsyncGenerator<ProviderEvent>;

const usageLimit: ProviderAnswer = async function* () {
  yield {
    kind: "quota_exhausted",
    ...ROUTE,
    resetEpochMs: null,
    message: "usage limit reached",
    reason: "quota",
  };
};

function httpFailure(status: number, body: string): ProviderAnswer {
  // biome-ignore lint/correctness/useYield: the provider fails before streaming anything
  return async function* () {
    throw new ProviderHttpError({ provider: ROUTE.provider, status, body });
  };
}

/** The provider answers every turn the same way, with one attempt before retries run out. */
function serve(answer: ProviderAnswer): void {
  if (realProvider === undefined) throw new Error("catalog provider is not registered");
  providers.register({
    ...realProvider,
    translateRequest: () => ({}),
    retryBudget: () => ({ maxAttempts: 1 }),
    startStreamAttempt: () => ({ events: answer(), abort: () => {} }),
  } as unknown as Provider);
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "provider-stopped-agent-run-"));
  setRuntimeKind("interactive");
});

afterEach(() => {
  if (realProvider !== undefined) providers.register(realProvider);
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  stopUsageSweepTimerForTests();
  for (const id of startedTasks.splice(0)) removeTask(id);
  emitQueue._resetForTests();
  resetEmitThrottleForTests();
  clearForkLifecyclesForTests();
  setRuntimeKind(runtimeBefore);
  removeScratch(workspace);
});

async function noteOfRun(
  answer: ProviderAnswer,
  multiProvider: boolean,
): Promise<string | undefined> {
  serve(answer);
  const sessionId = "provider-stopped-agent-session";
  const task = startTask({
    parentToolCallId: "provider-stopped-agent-call",
    agentName: "worker",
    cwd: workspace,
    sessionId,
    isBackgrounded: true,
  });
  startedTasks.push(task.id);
  const ctx: RequestContext = {
    ...ROUTE,
    effort: null,
    permissionMode: "default",
    multiProvider,
    cwd: workspace,
    sessionId,
    bgTaskId: task.id,
  };
  const result = await runForkLoopExternal({
    ctx,
    name: "worker",
    body: "Complete the directive.",
    allowSet: null,
    prompt: "Initial directive",
    forkId: task.id,
  });
  completeTask(task.id, { content: result.output, isError: result.isError });
  const item = emitQueue
    .peek({ class: "deferred_output" })
    .find((queued) => queued.replayKey?.startsWith(`bg:${task.id}:`));
  if (item?.payload.kind !== "task_notification_xml") return undefined;
  return /<note>([\s\S]*?)<\/note>/.exec(item.payload.text)?.[1];
}

describe("an agent run its provider stops", () => {
  const stops: [string, ProviderAnswer, string][] = [
    ["on its usage limit", usageLimit, "usage or rate limit"],
    [
      "on a server fault the retries outlast",
      httpFailure(500, '{"type":"error","error":{"type":"api_error","message":"Internal"}}'),
      "unavailable or overloaded",
    ],
    [
      "on an overload the retries outlast",
      httpFailure(529, '{"type":"error","error":{"type":"overloaded_error","message":"Busy"}}'),
      "unavailable or overloaded",
    ],
    [
      "on a sign-in it no longer accepts",
      httpFailure(
        401,
        '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      ),
      "did not accept its sign-in",
    ],
  ];

  it.each(
    stops,
  )("%s offers routing when the run allows a route switch", async (_, answer, lead) => {
    const note = await noteOfRun(answer, true);
    expect(note).toContain(lead);
    expect(note).toContain("with `routing`");
  });

  it.each(stops)("%s offers only its own route with the setting off", async (_, answer, lead) => {
    const note = await noteOfRun(answer, false);
    expect(note).toContain(lead);
    expect(note).not.toContain("routing");
  });

  it("on a request it refuses as invalid keeps the plain note", async () => {
    const note = await noteOfRun(
      httpFailure(
        400,
        '{"type":"error","error":{"type":"invalid_request_error","message":"messages: field required"}}',
      ),
      true,
    );
    expect(note).toStartWith("A task-notification fires each time this agent stops");
  });
});
