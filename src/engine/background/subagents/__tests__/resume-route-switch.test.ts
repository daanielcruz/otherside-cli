import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clear as clearInboxes } from "@/engine/agents/inbox.ts";
import {
  clear as clearBackgroundTasks,
  completeTask,
  resetEmitThrottleForTests,
  startTask,
  subscribeCompletion,
} from "@/engine/background/tasks/background.ts";
import * as bgControllers from "@/engine/background/tasks/background-controllers.ts";
import type { Provider } from "@/engine/contract/types.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  stopUsageSweepTimerForTests,
} from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { answer, clear as clearPermissionQueue, subscribe } from "@/kernel/channels/permission.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderEvent } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import { readDurableForkSpec } from "../fork/durable-spec.ts";
import { runForkLoopExternal } from "../fork/loop.ts";
import { clearForkLifecyclesForTests, resumeForkWithMessage } from "../lifecycle.ts";

registerAllProviders();

const SPAWN = { provider: "anthropic", model: "claude-opus-5-5" } as const;
const SWITCHED = { provider: "codex", model: "gpt-6.1-terra" } as const;

const credentials = (): CredentialsBundle =>
  ({
    codex: { accessToken: "placeholder" },
    anthropic: { accessToken: "placeholder" },
  }) as unknown as CredentialsBundle;

const realProviders = [providers.get(SPAWN.provider), providers.get(SWITCHED.provider)];
let routesServed: { provider: string; model: string }[] = [];
let workspace: string;

function answerEveryRoutePrompt(): () => void {
  return subscribe((queue) => {
    for (const pending of queue) {
      queueMicrotask(() => answer(pending.id, { decision: "allow", updates: [] }));
    }
  });
}

/** Each provider answers one short turn and records the route the request ran on. */
function serveTurns(): void {
  for (const real of realProviders) {
    if (real === undefined) throw new Error("catalog provider is not registered");
    providers.register({
      ...real,
      translateRequest: (ctx: RequestContext) => {
        routesServed.push({ provider: ctx.provider, model: ctx.model });
        return {};
      },
      startStreamAttempt: () => ({
        events: (async function* (): AsyncGenerator<ProviderEvent> {
          yield {
            kind: "text_delta",
            text: "done with enough words to end this turn without asking for more detail",
          };
          yield { kind: "message_stop", stop_reason: "stop" };
        })(),
        abort: () => {},
      }),
    } as unknown as Provider);
  }
}

function finished(taskId: string, generation: number): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = subscribeCompletion((task) => {
      if (task.id !== taskId || task.runGeneration !== generation) return;
      unsubscribe();
      resolve();
    });
  });
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "resume-route-switch-"));
  routesServed = [];
  clearPermissionQueue();
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  setCredentialsLoaderForTests(credentials);
  serveTurns();
});

afterEach(() => {
  for (const real of realProviders) if (real !== undefined) providers.register(real);
  setCredentialsLoaderForTests(null);
  clearPermissionQueue();
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  stopUsageSweepTimerForTests();
  clearInboxes();
  clearBackgroundTasks();
  resetEmitThrottleForTests();
  bgControllers._resetForTests();
  clearForkLifecyclesForTests();
  removeScratch(workspace);
});

describe("an agent moved onto another route by a resume", () => {
  it.each([
    "in the same process",
    "after the process restarts",
  ] as const)("stays on that route when it is resumed again with no routing, %s", async (when) => {
    const sessionId = "route-switch-session";
    const task = startTask({
      parentToolCallId: "route-switch-call",
      agentName: "worker",
      cwd: workspace,
      sessionId,
      isBackgrounded: true,
    });
    const ctx: RequestContext = {
      ...SPAWN,
      effort: null,
      permissionMode: "default",
      multiProvider: true,
      cwd: workspace,
      sessionId,
      bgTaskId: task.id,
    };
    const first = await runForkLoopExternal({
      ctx,
      name: "worker",
      body: "Complete the directive.",
      allowSet: null,
      prompt: "Initial directive",
      forkId: task.id,
    });
    completeTask(task.id, { content: first.output, isError: first.isError });

    const stopAnswering = answerEveryRoutePrompt();
    try {
      const switchedRun = finished(task.id, 1);
      expect(
        await resumeForkWithMessage(task.id, "Continue on the other route", ctx, SWITCHED),
      ).toMatchObject({ delivered: true, resumed: true });
      await switchedRun;
    } finally {
      stopAnswering();
    }
    expect(routesServed.at(-1)).toEqual(SWITCHED);

    if (when === "after the process restarts") clearForkLifecyclesForTests();
    const plainRun = finished(task.id, 2);
    expect(await resumeForkWithMessage(task.id, "Keep going", ctx)).toMatchObject({
      delivered: true,
      resumed: true,
    });
    await plainRun;

    expect(routesServed.at(-1)).toEqual(SWITCHED);
    const durable = await readDurableForkSpec({ cwd: workspace, sessionId, forkId: task.id });
    expect({ provider: durable?.provider, model: durable?.model }).toEqual(SWITCHED);
  });
});
