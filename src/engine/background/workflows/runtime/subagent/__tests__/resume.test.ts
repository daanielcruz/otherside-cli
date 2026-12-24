import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  setRoutingUsage,
} from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { createWorkflowBudget, createWorkflowTokenMeter } from "../../budget/budget.ts";
import { indexWorkflowRecords, type WorkflowRunRecord } from "../../history/run-ledger.ts";
import { deriveAgentCacheKey, deriveLegacyAgentCacheKey } from "../agent-cache-key.ts";
import { createWorkflowSubagentBridge } from "../bridge.ts";
import type { WorkflowAgentEvent } from "../bridge-contract.ts";
import type { WorkflowForkRunner } from "../fork-retries.ts";

registerAllProviders();
const context: RequestContext = {
  provider: "codex",
  model: "gpt-6.1-terra",
  effort: "high",
  permissionMode: "default",
  multiProvider: true,
  sessionId: "fixture",
  cwd: process.cwd(),
};
beforeEach(() => {
  setCredentialsLoaderForTests(() => ({
    codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 9999999999999 },
    deepseek: { apiKey: "fixture" },
  }));
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  for (const provider of ["codex", "deepseek"] as const)
    setRoutingUsage(provider, { trackingStatus: "untracked", balanceStatus: "unknown" });
});
afterEach(() => setCredentialsLoaderForTests(null));
async function fixture(
  seed: WorkflowRunRecord[] = [],
  runner?: WorkflowForkRunner,
  multiProvider = true,
  spent = 0,
  signal = new AbortController().signal,
) {
  const rows: WorkflowRunRecord[] = [];
  const events: WorkflowAgentEvent[] = [];
  const calls: string[] = [];
  const failures: string[] = [];
  let firstLiveDone: number | undefined;
  const meter = createWorkflowTokenMeter(spent);
  const bridge = await createWorkflowSubagentBridge({
    ctx: { ...context, multiProvider },
    runId: "wf_fixture",
    parentToolCallId: "fixture",
    signal,
    meter,
    budget: createWorkflowBudget({ meter, total: spent || null }),
    onAgentEvent: (event) => events.push(event),
    recordFailure: (message) => failures.push(message),
    runLog: {
      ...indexWorkflowRecords(seed),
      persistRecord: async (record) => {
        rows.push(record);
      },
    },
    runFork: async (request) => {
      firstLiveDone ??= [...new Map(events.map((event) => [event.index, event])).values()].filter(
        (event) => event.state === "done",
      ).length;
      calls.push(request.prompt);
      return runner ? runner(request) : { output: `answer:${request.prompt}`, isError: false };
    },
  });
  return { bridge, rows, events, calls, failures, firstLiveDone: () => firstLiveDone };
}

describe("typed terminal outcomes", () => {
  test("structured refusals are never successes and do not change providers", async () => {
    const run = await fixture([], async () => ({
      output: "fixture refusal",
      isError: false,
      stopReason: "refusal",
    }));
    await expect(run.bridge.agent("refused", { throwOnError: true })).rejects.toMatchObject({
      category: "refusal",
      retryable: false,
    });
    expect(run.calls).toHaveLength(1);
    expect(indexWorkflowRecords(run.rows).outputsByCacheKey.size).toBe(0);
    const failed = run.rows.filter((row) => row.type === "failed");
    expect(failed).toHaveLength(1);
    expect(run.failures).toHaveLength(1);
    expect(failed[0]).toMatchObject({ category: "refusal", message: "fixture refusal" });
  });
  test("ordinary text is not classified by refusal phrases", async () => {
    const run = await fixture([], async () => ({
      output: "The fixture explains why a request was refused.",
      isError: false,
    }));
    expect(await run.bridge.agent("explanation")).toContain("explains");
    expect(indexWorkflowRecords(run.rows).outputsByCacheKey.size).toBe(1);
  });
  test("a throw inside a combinator records one terminal cause per attempt", async () => {
    const run = await fixture([], async () => ({ output: "terminal fixture", isError: true }));
    expect(
      await run.bridge.parallel([() => run.bridge.agent("fails", { throwOnError: true })]),
    ).toEqual([null]);
    expect(run.failures).toHaveLength(1);
    expect(run.rows.filter((row) => row.type === "failed")).toHaveLength(1);
  });
});

describe("workflow accounting", () => {
  test("a spent budget still allows every replay while new usage is journaled per route", async () => {
    const first = await fixture([], async (request) => {
      request.sink?.({
        kind: "fork_usage",
        forkId: "fixture",
        inputTokens: 0,
        outputTokens: 100,
        provider: "deepseek",
        model: "deepseek-flash",
      });
      return { output: request.prompt, isError: false };
    });
    await first.bridge.agent("metered");
    const usage = indexWorkflowRecords(first.rows).events.filter(
      (event) => event.type === "usage_delta",
    );
    expect(usage).toHaveLength(1);
    expect(usage[0]?.route?.provider).toBe("deepseek");
    const resumed = await fixture(first.rows, undefined, true, 100);
    expect(await resumed.bridge.agent("metered")).toBe("metered");
    expect(resumed.rows.filter((row) => row.type === "usage_delta")).toEqual([]);
  });
  test("reservations and post-queue checks stop a queued fleet after its budget is spent", async () => {
    const meter = createWorkflowTokenMeter();
    const budget = createWorkflowBudget({ meter, total: 1 });
    let calls = 0;
    const bridge = await createWorkflowSubagentBridge({
      ctx: context,
      parentToolCallId: "fixture",
      runId: "wf_budget",
      signal: new AbortController().signal,
      meter,
      budget,
      runFork: async (request) => {
        calls++;
        await Bun.sleep(1);
        request.sink?.({
          kind: "fork_usage",
          forkId: "fixture",
          inputTokens: 0,
          outputTokens: 100,
        });
        return { output: "done", isError: false };
      },
    });
    await bridge.parallel(
      Array.from({ length: 24 }, (_, index) => () => bridge.agent(`task-${index}`)),
    );
    expect(calls).toBe(1);
    expect(meter.spent()).toBe(100);
  });
});

describe("workflow closure", () => {
  test("an aborted complete result remains reusable while new dispatches stop", async () => {
    const controller = new AbortController();
    const run = await fixture(
      [],
      async () => {
        controller.abort();
        return { output: "late complete", isError: false };
      },
      true,
      0,
      controller.signal,
    );
    await expect(run.bridge.agent("late")).rejects.toThrow("aborted");
    await run.bridge.close();
    expect(run.rows.some((row) => row.type === "late_completion")).toBe(true);
    await expect(run.bridge.agent("after-close")).rejects.toThrow("closed");
    const resumed = await fixture(run.rows);
    expect(await resumed.bridge.agent("late")).toBe("late complete");
    expect(resumed.calls).toEqual([]);
  });
});

describe("independent completed tasks", () => {
  test("route, policy, previous result and cosmetic fields do not identify work", () => {
    const key = deriveAgentCacheKey("prompt", {}, "root/agent:0");
    for (const options of [
      { provider: "deepseek", model: "deepseek-flash", effort: "medium" },
      { throwOnError: true },
      { label: "renamed", phase: "renamed" },
      { effort: "invalid" },
    ]) {
      expect(deriveAgentCacheKey("prompt", options, "root/agent:0", "different")).toBe(key);
    }
    expect(
      deriveAgentCacheKey("prompt", { model: "a", routeIdentity: true }, "root/agent:0"),
    ).not.toBe(deriveAgentCacheKey("prompt", { model: "b", routeIdentity: true }, "root/agent:0"));
    expect(deriveAgentCacheKey("prompt", { schema: { type: "number" } }, "root/agent:0")).not.toBe(
      key,
    );
  });
  test.each([null, false, 0, ""])("commits and reuses the structured value %j", async (value) => {
    const first = await fixture([], async () => ({
      output: JSON.stringify(value),
      structured: value,
      isError: false,
    }));
    expect(await first.bridge.agent("value", { schema: {} })).toEqual(value);
    const resumed = await fixture(first.rows, undefined, false, 100);
    expect(
      await resumed.bridge.agent("value", { schema: {}, model: "unavailable", throwOnError: true }),
    ).toEqual(value);
    expect(resumed.calls).toEqual([]);
    expect(resumed.events.at(-1)?.agentId).toBe(first.events.at(-1)?.agentId);
  });
  test("adding a stage or item does not invalidate existing members", async () => {
    const first = await fixture();
    await first.bridge.pipeline([1, 2], (item: unknown) => first.bridge.agent(`a${item}`));
    const second = await fixture(first.rows);
    await second.bridge.pipeline(
      [1, 2],
      (item: unknown) => second.bridge.agent(`a${item}`),
      (_: unknown, item: unknown) => second.bridge.agent(`b${item}`),
    );
    expect(second.calls.sort()).toEqual(["b1", "b2"]);
    const parallel = await fixture();
    await parallel.bridge.parallel(["a", "b"].map((prompt) => () => parallel.bridge.agent(prompt)));
    const extended = await fixture(parallel.rows);
    await extended.bridge.parallel(
      ["a", "b", "c"].map((prompt) => () => extended.bridge.agent(prompt)),
    );
    expect(extended.calls).toEqual(["c"]);
  });
  test("explicit keys stabilize concurrent root chains", async () => {
    const first = await fixture([], async (request) => {
      await Bun.sleep(request.prompt === "a0" ? 3 : 0);
      return { output: request.prompt, isError: false };
    });
    await Promise.all(
      [0, 1, 2].map(async (item) => {
        await first.bridge.agent(`a${item}`, { key: `a${item}` });
        return first.bridge.agent(`b${item}`, { key: `b${item}` });
      }),
    );
    const resumed = await fixture(first.rows);
    await Promise.all(
      [0, 1, 2].map(async (item) => {
        await resumed.bridge.agent(`a${item}`, { key: `a${item}` });
        return resumed.bridge.agent(`b${item}`, { key: `b${item}` });
      }),
    );
    expect(resumed.calls).toEqual([]);
  });
  test("an unchanged v5 sequential script imports successes without prefix exhaustion", async () => {
    let previous = "";
    const rows = ["a", "b", "c"].map((prompt, index) => {
      const key = deriveLegacyAgentCacheKey(prompt, {}, `root/agent:${index}`, previous, "default");
      previous = key;
      return { type: "result" as const, key, agentId: `old-${index}`, result: `old:${prompt}` };
    });
    const resumed = await fixture(rows);
    for (const prompt of ["a", "b", "c"])
      expect(await resumed.bridge.agent(prompt)).toBe(`old:${prompt}`);
    expect(resumed.calls).toEqual([]);
    expect(resumed.rows.filter((row) => row.type === "succeeded")).toHaveLength(3);
  });
});

test("120-task kill and resume preserves every complete late result without rerunning earlier phases", async () => {
  const controller = new AbortController();
  let completed = 0;
  const baseline = await fixture(
    [],
    async (request) => {
      await Bun.sleep(1);
      if (++completed === 56) controller.abort();
      return { output: `answer:${request.prompt}`, isError: false };
    },
    true,
    0,
    controller.signal,
  );
  await plan(baseline);
  await baseline.bridge.close();
  const prior = indexWorkflowRecords(baseline.rows).outputsByCacheKey.size;
  expect(prior).toBeGreaterThanOrEqual(56);
  expect(baseline.rows.some((row) => row.type === "late_completion")).toBe(true);
  const resumed = await fixture(baseline.rows);
  await plan(resumed);
  expect(resumed.calls).toHaveLength(120 - prior);
  expect(resumed.events.filter((event) => event.cached)).toHaveLength(prior);
  expect(resumed.firstLiveDone()).toBe(prior);
  expect(resumed.calls.some((prompt) => prompt.startsWith("p0:") || prompt.startsWith("p1:"))).toBe(
    false,
  );
});

const few = new Set(["p2:0:0", "p2:1:0", "p2:2:0", "p2:3:0"]);
const many = new Set<string>();
for (const phase of [0, 2, 4])
  for (let item = 0; item < 12; item++) many.add(`p${phase}:${item}:0`);
for (const phase of [1, 3]) for (let item = 0; item < 6; item++) many.add(`p${phase}:${item}:1`);
async function plan(
  run: Awaited<ReturnType<typeof fixture>>,
  options: { edit?: boolean; insert?: boolean; reroute?: Set<string> } = {},
) {
  const call = (phase: number, item: number, stage: number) => {
    const prompt = `p${phase}:${item}:${stage}`;
    return run.bridge.agent(
      prompt + (options.edit && phase === 4 && item === 0 ? ":EDIT" : ""),
      options.reroute?.has(prompt)
        ? { provider: "deepseek", model: "deepseek-flash", effort: "medium" }
        : {},
    );
  };
  for (let phase = 0; phase < 5; phase++) {
    if (options.insert && phase === 4) await run.bridge.agent("inserted");
    if (phase % 2 === 0)
      await run.bridge.parallel(
        Array.from({ length: 24 }, (_, item) => () => call(phase, item, 0)),
      );
    else
      await run.bridge.pipeline(
        Array.from({ length: 12 }, (_, item) => item),
        (_: unknown, item: unknown) => call(phase, Number(item), 0),
        (_: unknown, item: unknown) => call(phase, Number(item), 1),
      );
  }
}
for (const [name, failed] of [
  ["few", few],
  ["forty-percent", many],
  ["healthy", new Set<string>()],
] as const) {
  describe(`120 tasks across five phases: ${name}`, () => {
    for (const variant of ["a", "b", "c", "e", "e2"] as const)
      test(`resume ${variant} runs only missing or changed inputs`, async () => {
        const baseline = await fixture([], async (request) => ({
          output: `answer:${request.prompt}`,
          isError: failed.has(request.prompt),
        }));
        await plan(baseline);
        expect(indexWorkflowRecords(baseline.rows).outputsByCacheKey.size).toBe(120 - failed.size);
        const resumed = await fixture(baseline.rows, undefined, variant !== "c");
        await plan(resumed, {
          edit: variant === "e",
          insert: variant === "e2",
          reroute: variant === "b" ? failed : new Set(),
        });
        const expected = new Set(failed);
        if (variant === "e") {
          expected.delete("p4:0:0");
          expected.add("p4:0:0:EDIT");
        }
        if (variant === "e2") expected.add("inserted");
        expect(resumed.calls.sort()).toEqual([...expected].sort());
        if (resumed.calls.length) expect(resumed.firstLiveDone()).toBe(120 - failed.size);
        expect(resumed.events.filter((event) => event.cached)).toHaveLength(
          120 + (variant === "e2" ? 1 : 0) - expected.size,
        );
      });
  });
}
