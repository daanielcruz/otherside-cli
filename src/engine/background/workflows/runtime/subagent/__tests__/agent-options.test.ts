import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  indexWorkflowRecords,
  type WorkflowDispatchRecord,
  type WorkflowRunRecord,
} from "@/engine/background/workflows/runtime/history/run-ledger.ts";
import { WORKFLOW_AGENT_SKIP_REASON } from "@/engine/background/workflows/runtime/store/types.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  resetQuotaRefreshMetaForTests,
  setQuotaRefresherForTests,
} from "@/engine/providers/quota-refresh.ts";
import { clearRoutingUsage, setRoutingUsage } from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { workflowAuthoringPrompt } from "@/engine/tools/dynamic/Workflow.ts";
import workflowAuthoringSkill from "@/harness/skills/workflow-authoring/SKILL.md" with {
  type: "text",
};
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { CredentialsBundle } from "@/kernel/storage/credentials.ts";
import { deriveLegacyAgentCacheKey, normalizeAgentCacheKeyOptions } from "../agent-cache-key.ts";
import {
  readAgentOptions,
  renderWorkflowAgentSignature,
  WORKFLOW_AGENT_CACHE_KEYS,
} from "../agent-options.ts";
import { resolveWorkflowAgentModelContextDetailed } from "../agent-routing.ts";
import { createWorkflowSubagentBridge, setWorkflowForkRunnerForTests } from "../bridge.ts";
import type { WorkflowAgentEvent } from "../bridge-contract.ts";
import { setWorkflowBackoffSleepForTests } from "../fork-retries.ts";

registerAllProviders();

function ctx(multiProvider = false): RequestContext {
  return ctxWith("codex", "gpt-6.1-terra", multiProvider);
}

function ctxWith(
  provider: string,
  model: string,
  multiProvider = false,
  cwd = "/tmp",
): RequestContext {
  return {
    provider: provider as RequestContext["provider"],
    model,
    effort: null,
    permissionMode: "default",
    multiProvider,
    sessionId: "test-session",
    cwd,
  };
}

async function makeTempGitRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "otherside-wf-worktree-"));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir });
  await writeFile(join(dir, "readme.txt"), "hello");
  execFileSync("git", ["add", "readme.txt"], { cwd: dir });
  execFileSync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "init",
    ],
    { cwd: dir },
  );
  return dir;
}

function observeProvider(provider: Parameters<typeof setRoutingUsage>[0]): void {
  setRoutingUsage(provider, {
    trackingStatus: "untracked",
    balanceStatus: "unknown",
  });
}

function memoryRunLog(seed: WorkflowRunRecord[] = []): {
  storedRecords: WorkflowRunRecord[];
  runLog: {
    persistRecord: (record: WorkflowRunRecord) => Promise<void>;
    outputsByCacheKey: ReturnType<typeof indexWorkflowRecords>["outputsByCacheKey"];
    dispatchesByCacheKey: ReturnType<typeof indexWorkflowRecords>["dispatchesByCacheKey"];
  };
} {
  const recoveryIndex = indexWorkflowRecords(seed);
  const storedRecords: WorkflowRunRecord[] = [];
  return {
    storedRecords,
    runLog: {
      persistRecord: async (record) => {
        storedRecords.push(record);
      },
      outputsByCacheKey: recoveryIndex.outputsByCacheKey,
      dispatchesByCacheKey: recoveryIndex.dispatchesByCacheKey,
    },
  };
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!predicate() && Date.now() < deadline) await Bun.sleep(1);
  expect(predicate()).toBe(true);
}

describe("readAgentOptions", () => {
  it("parses only boolean terminal-error overrides", () => {
    expect(readAgentOptions({ throwOnError: true })).toMatchObject({ throwOnError: true });
    expect(readAgentOptions({ throwOnError: false })).toMatchObject({ throwOnError: false });
    expect(readAgentOptions({ throwOnError: "true" })).not.toHaveProperty("throwOnError");
  });

  it("parses model and effort while ignoring unknown options", () => {
    const opts = readAgentOptions({ model: "gpt-6-luna", effort: "high", rank: 2 });
    expect(opts).toEqual({ model: "gpt-6-luna", effort: "high" });
  });

  it("ignores an invalid effort override", () => {
    expect(readAgentOptions({ effort: "ultra" })).not.toHaveProperty("effort");
  });
});

describe("WORKFLOW_AGENT_OPTIONS single source of truth", () => {
  it("renders the base signature in the workflow authoring guide", () => {
    const guide = workflowAuthoringPrompt(workflowAuthoringSkill, ctx(false));
    expect(guide).toContain(renderWorkflowAgentSignature(false));
  });

  it("exposes the exact agent() fields for each Multi-provider state", () => {
    const disabled = renderWorkflowAgentSignature(false);
    const defaultMode = renderWorkflowAgentSignature(true);
    expect(disabled).toContain("model?: string");
    expect(disabled).toContain("effort?: string");
    expect(disabled).not.toContain("provider?:");
    expect(defaultMode).toContain("provider?: string");
    expect(defaultMode).toContain("model?: string");
  });

  it("cache keys cover the routing/output options and exclude cosmetic fields", () => {
    expect([...WORKFLOW_AGENT_CACHE_KEYS].sort()).toEqual([
      "agentType",
      "effort",
      "isolation",
      "model",
      "provider",
      "schema",
      "throwOnError",
    ]);
    expect(WORKFLOW_AGENT_CACHE_KEYS).not.toContain("label");
    expect(WORKFLOW_AGENT_CACHE_KEYS).not.toContain("phase");
  });
});

describe("normalizeAgentCacheKeyOptions", () => {
  it("includes model in workflow agent cache keys while ignoring options outside the key", () => {
    expect(normalizeAgentCacheKeyOptions({ model: "x", label: "y" })).toBe(
      JSON.stringify({ model: "x" }),
    );
  });
});

describe("workflow agent runtime overrides", () => {
  it("passes model and effort overrides into the fork context", async () => {
    const captured: { model?: string; effort?: string | null } = {};
    const signal = new AbortController().signal;
    setWorkflowForkRunnerForTests(async (request) => {
      captured.model = request.ctx.model;
      captured.effort = request.ctx.effort;
      return { output: "ok", isError: false };
    });

    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(true),
        parentToolCallId: "parent-tool-call",
        runId: "wf-test-run",
        signal,
      });

      await bridge.agent("test prompt", {
        model: "gpt-6-luna",
        effort: "high",
      });

      expect(captured).toEqual({ model: "gpt-6-luna", effort: "high" });
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("treats Default provider/model pins literally", async () => {
    setCredentialsLoaderForTests(
      () => ({ codex: { accessToken: "test" } }) as unknown as CredentialsBundle,
    );
    const captured: { provider?: string; model?: string } = {};
    setWorkflowForkRunnerForTests(async (request) => {
      captured.provider = request.ctx.provider;
      captured.model = request.ctx.model;
      return { output: "ok", isError: false };
    });
    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(true),
        parentToolCallId: "parent-tool-call",
        runId: "wf-default-pin",
        signal: new AbortController().signal,
      });
      await bridge.agent("literal pin", {
        provider: "codex",
        model: "gpt-6-luna",
      });
      expect(captured).toEqual({ provider: "codex", model: "gpt-6-luna" });
    } finally {
      setWorkflowForkRunnerForTests(null);
      setCredentialsLoaderForTests(null);
    }
  });

  it("preserves the longest unchanged prefix in a sequential chain", async () => {
    const first = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => ({
      output: `cached ${request.prompt}`,
      isError: false,
    }));

    try {
      const initial = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent-tool-call",
        runId: "wf-sequential-seed",
        signal: new AbortController().signal,
        runLog: first.runLog,
      });
      await initial.agent("A");
      await initial.agent("B");
      await initial.agent("C");

      const seed = first.storedRecords.filter(
        (entry) => !(entry.type === "succeeded" && entry.value === "cached B"),
      );
      const resumedRunLog = memoryRunLog(seed);
      const promptsRun: string[] = [];
      setWorkflowForkRunnerForTests(async (request) => {
        promptsRun.push(request.prompt);
        return { output: `live ${request.prompt}`, isError: false };
      });
      const resumed = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent-tool-call",
        runId: "wf-sequential-resume",
        signal: new AbortController().signal,
        runLog: resumedRunLog.runLog,
      });

      await expect(resumed.agent("A")).resolves.toBe("cached A");
      await expect(resumed.agent("B")).resolves.toBe("live B");
      await expect(resumed.agent("C")).resolves.toBe("cached C");
      expect(promptsRun).toEqual(["B"]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("reuses one physical worktree across a throttle retry when isolation is worktree", async () => {
    // The owner creates one physical worktree and hands the same handle to the
    // throttle retry instead of rebuilding from potentially drifted source.
    const capturedPaths: (string | undefined)[] = [];
    const signal = new AbortController().signal;
    const repoDir = await makeTempGitRepo();
    setWorkflowBackoffSleepForTests(async () => {});
    setWorkflowForkRunnerForTests(async (request) => {
      capturedPaths.push(request.worktree?.path);
      if (capturedPaths.length === 1) {
        return {
          output: "thin response",
          isError: false,
          outputTokens: 0,
          durationMs: 90_001,
        };
      }
      return { output: "ok", isError: false };
    });

    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctxWith("codex", "gpt-6.1-terra", false, repoDir),
        parentToolCallId: "parent-tool-call",
        runId: "wf-test-run",
        signal,
      });

      await bridge.agent("test prompt", { isolation: "worktree" });

      expect(capturedPaths.length).toBe(2);
      expect(capturedPaths[0]).toBeDefined();
      expect(capturedPaths[0]).toBe(capturedPaths[1]);
      expect(
        capturedPaths[0]?.includes(join(".otherside", "worktrees", "workflow-wf-test-run-")),
      ).toBe(true);
    } finally {
      setWorkflowForkRunnerForTests(null);
      setWorkflowBackoffSleepForTests(null);
      await rm(repoDir, { recursive: true, force: true });
    }
  });
});

describe("workflow run-log dispatch records", () => {
  it("indexes dispatch records by cache key", () => {
    const key = "v4:abc";
    const snapshot = indexWorkflowRecords([
      { type: "started", key, agentId: "agent-1" },
      { type: "started", key, agentId: "agent-2" },
      { type: "result", key: "v4:other", agentId: "agent-3", result: "ok" },
      { type: "meta", args: { x: 1 } },
    ]);
    expect(snapshot.dispatchesByCacheKey.get(key)?.map((entry) => entry.agentId)).toEqual([
      "agent-1",
      "agent-2",
    ]);
    expect(snapshot.outputsByCacheKey.has(key)).toBe(false);
    expect(snapshot.outputsByCacheKey.get("v4:other")?.result).toBe("ok");
    expect(snapshot.runMetadata?.args).toEqual({ x: 1 });
  });

  it("logs a respawn notice on cache miss when the key was previously started", async () => {
    const logs: string[] = [];
    const keyA = deriveLegacyAgentCacheKey("A", undefined, "root/agent:0", "", "disabled");
    const prior: WorkflowDispatchRecord = {
      type: "started",
      key: keyA,
      agentId: "workflow-old-run-1",
    };
    setWorkflowForkRunnerForTests(async () => ({
      output: "live A",
      isError: false,
    }));
    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent-tool-call",
        runId: "wf-respawn-run",
        signal: new AbortController().signal,
        log: (message) => logs.push(message),
        runLog: {
          persistRecord: async () => {},
          outputsByCacheKey: new Map(),
          dispatchesByCacheKey: new Map([[keyA, [prior]]]),
        },
      });
      await expect(bridge.agent("A")).resolves.toBe("live A");
      expect(logs).toEqual([
        'respawning agent "A" — previous attempt started but never completed (1)',
      ]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("does not log a respawn notice when the key was never started", async () => {
    const logs: string[] = [];
    setWorkflowForkRunnerForTests(async () => ({
      output: "live",
      isError: false,
    }));
    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent-tool-call",
        runId: "wf-fresh-run",
        signal: new AbortController().signal,
        log: (message) => logs.push(message),
        runLog: {
          persistRecord: async () => {},
          outputsByCacheKey: new Map(),
          dispatchesByCacheKey: new Map(),
        },
      });
      await expect(bridge.agent("fresh")).resolves.toBe("live");
      expect(logs).toEqual([]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });
});

describe("workflow resume structural replay", () => {
  it("keeps parallel siblings independent when the middle branch misses", async () => {
    const first = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => ({
      output: `cached ${request.prompt}`,
      isError: false,
    }));
    try {
      const initial = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-parallel-seed",
        signal: new AbortController().signal,
        runLog: first.runLog,
      });
      await initial.parallel(["A", "B", "C"].map((prompt) => () => initial.agent(prompt)));

      const seed = first.storedRecords.filter(
        (entry) => !(entry.type === "succeeded" && entry.value === "cached B"),
      );
      const resumedRunLog = memoryRunLog(seed);
      const live: string[] = [];
      setWorkflowForkRunnerForTests(async (request) => {
        live.push(request.prompt);
        return { output: `live ${request.prompt}`, isError: false };
      });
      const resumed = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-parallel-resume",
        signal: new AbortController().signal,
        runLog: resumedRunLog.runLog,
      });

      await expect(
        resumed.parallel(["A", "B", "C"].map((prompt) => () => resumed.agent(prompt))),
      ).resolves.toEqual(["cached A", "live B", "cached C"]);
      expect(live).toEqual(["B"]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("keeps structural keys stable across opposite completion orders", async () => {
    const run = async (delays: Record<string, number>): Promise<Map<string, string>> => {
      const memory = memoryRunLog();
      setWorkflowForkRunnerForTests(async (request) => {
        await Bun.sleep(delays[request.prompt] ?? 0);
        return { output: request.prompt, isError: false };
      });
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-order",
        signal: new AbortController().signal,
        runLog: memory.runLog,
      });
      await bridge.parallel(["A", "B", "C"].map((prompt) => () => bridge.agent(prompt)));
      return new Map(
        memory.storedRecords
          .filter(
            (
              entry,
            ): entry is Extract<WorkflowRunRecord, { type: string }> & {
              type: "succeeded";
              value: unknown;
              taskId: string;
            } => entry.type === "succeeded",
          )
          .map((entry) => [String(entry.value), entry.taskId!]),
      );
    };

    try {
      const slowA = await run({ A: 20, B: 10, C: 0 });
      const slowC = await run({ A: 0, B: 10, C: 20 });
      expect(slowA).toEqual(slowC);
      expect(new Set(slowA.values()).size).toBe(3);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("isolates pipeline items while preserving stage dependency", async () => {
    const execute = async (bridge: Awaited<ReturnType<typeof createWorkflowSubagentBridge>>) =>
      bridge.pipeline(
        ["x", "y"],
        (_value: unknown, item: unknown) => bridge.agent(`${item}:s1`),
        (value: unknown) => bridge.agent(`${value}:s2`),
      );
    const first = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => ({
      output: request.prompt,
      isError: false,
    }));
    try {
      const initial = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-pipeline-seed",
        signal: new AbortController().signal,
        runLog: first.runLog,
      });
      await execute(initial);

      const seed = first.storedRecords.filter(
        (entry) => !(entry.type === "succeeded" && entry.value === "x:s1"),
      );
      const resumedRunLog = memoryRunLog(seed);
      const live: string[] = [];
      setWorkflowForkRunnerForTests(async (request) => {
        live.push(request.prompt);
        return { output: request.prompt, isError: false };
      });
      const resumed = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-pipeline-resume",
        signal: new AbortController().signal,
        runLog: resumedRunLog.runLog,
      });

      await expect(execute(resumed)).resolves.toEqual(["x:s1:s2", "y:s1:s2"]);
      expect(live).toEqual(["x:s1"]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("composes parallel to pipeline paths without cross-branch invalidation", async () => {
    const execute = async (bridge: Awaited<ReturnType<typeof createWorkflowSubagentBridge>>) =>
      bridge.parallel(
        ["left", "right"].map(
          (item) => () =>
            bridge.pipeline(
              [item],
              (_value: unknown, original: unknown) => bridge.agent(`${original}:s1`),
              (value: unknown) => bridge.agent(`${value}:s2`),
            ),
        ),
      );
    const first = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => ({
      output: request.prompt,
      isError: false,
    }));
    try {
      const initial = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-nest-pp-seed",
        signal: new AbortController().signal,
        runLog: first.runLog,
      });
      await execute(initial);
      const seed = first.storedRecords.filter(
        (entry) => !(entry.type === "succeeded" && entry.value === "right:s1"),
      );
      const resumedRunLog = memoryRunLog(seed);
      const live: string[] = [];
      setWorkflowForkRunnerForTests(async (request) => {
        live.push(request.prompt);
        return { output: request.prompt, isError: false };
      });
      const resumed = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-nest-pp-resume",
        signal: new AbortController().signal,
        runLog: resumedRunLog.runLog,
      });

      await execute(resumed);
      expect(live).toEqual(["right:s1"]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("composes pipeline to parallel paths and invalidates only the dependent item", async () => {
    const execute = async (bridge: Awaited<ReturnType<typeof createWorkflowSubagentBridge>>) =>
      bridge.pipeline(
        ["left", "right"],
        async (_value: unknown, item: unknown) =>
          bridge.parallel(["a", "b"].map((suffix) => () => bridge.agent(`${item}:${suffix}`))),
        (value: unknown, item: unknown) => bridge.agent(`${item}:judge:${JSON.stringify(value)}`),
      );
    const first = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => ({
      output: request.prompt,
      isError: false,
    }));
    try {
      const initial = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-nest-ppl-seed",
        signal: new AbortController().signal,
        runLog: first.runLog,
      });
      await execute(initial);
      const seed = first.storedRecords.filter(
        (entry) => !(entry.type === "succeeded" && entry.value === "right:b"),
      );
      const resumedRunLog = memoryRunLog(seed);
      const live: string[] = [];
      setWorkflowForkRunnerForTests(async (request) => {
        live.push(request.prompt);
        return { output: request.prompt, isError: false };
      });
      const resumed = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-nest-ppl-resume",
        signal: new AbortController().signal,
        runLog: resumedRunLog.runLog,
      });

      await execute(resumed);
      expect(live).toEqual(["right:b"]);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("reuses completed siblings after a partially aborted parallel batch", async () => {
    // All three run at once: a queued agent never starts after the abort, and a
    // machine with few processors would queue the third.
    const savedConcurrency = process.env.OTHERSIDE_CODEX_CONCURRENCY;
    process.env.OTHERSIDE_CODEX_CONCURRENCY = "3";
    const controller = new AbortController();
    const first = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => {
      if (request.prompt !== "A") await Bun.sleep(20);
      return { output: `done ${request.prompt}`, isError: false };
    });
    try {
      const initial = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-abort-partial",
        signal: controller.signal,
        runLog: first.runLog,
        onAgentEvent: (event) => {
          if (event.state === "done" && event.prompt === "A") controller.abort();
        },
      });
      await initial.parallel(["A", "B", "C"].map((prompt) => () => initial.agent(prompt)));
      expect(
        first.storedRecords
          .filter(
            (
              entry,
            ): entry is Extract<WorkflowRunRecord, { type: string }> & {
              type: "succeeded";
              value: unknown;
              taskId: string;
            } => entry.type === "succeeded",
          )
          .map((entry) => entry.value),
      ).toEqual(["done A"]);

      const resumedRunLog = memoryRunLog(first.storedRecords);
      const live: string[] = [];
      setWorkflowForkRunnerForTests(async (request) => {
        live.push(request.prompt);
        return { output: `resumed ${request.prompt}`, isError: false };
      });
      const resumed = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-abort-resume",
        signal: new AbortController().signal,
        runLog: resumedRunLog.runLog,
      });

      await expect(
        resumed.parallel(["A", "B", "C"].map((prompt) => () => resumed.agent(prompt))),
      ).resolves.toEqual(["done A", "done B", "done C"]);
      expect(live).toEqual([]);
    } finally {
      setWorkflowForkRunnerForTests(null);
      if (savedConcurrency === undefined) delete process.env.OTHERSIDE_CODEX_CONCURRENCY;
      else process.env.OTHERSIDE_CODEX_CONCURRENCY = savedConcurrency;
    }
  });

  it("does not emit done until output persistence resolves", async () => {
    let releaseWrite: (() => void) | undefined;
    let outputWriteStarted = false;
    const blocked = new Promise<void>((resolve) => {
      releaseWrite = resolve;
    });
    const events: string[] = [];
    const snapshot = indexWorkflowRecords([]);
    setWorkflowForkRunnerForTests(async () => ({
      output: "durable",
      isError: false,
    }));
    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-durable-done",
        signal: new AbortController().signal,
        onAgentEvent: (event) => events.push(event.state),
        runLog: {
          outputsByCacheKey: snapshot.outputsByCacheKey,
          dispatchesByCacheKey: snapshot.dispatchesByCacheKey,
          persistRecord: async (entry) => {
            if (entry.type !== "succeeded") return;
            outputWriteStarted = true;
            await blocked;
          },
        },
      });
      const pending = bridge.agent("A");
      await waitUntil(() => outputWriteStarted);
      expect(events).not.toContain("done");
      releaseWrite?.();
      await expect(pending).resolves.toBe("durable");
      expect(events.at(-1)).toBe("done");
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("never caches null, terminal errors, or user skips", async () => {
    const memory = memoryRunLog();
    setWorkflowForkRunnerForTests(async (request) => {
      if (request.prompt === "null") return { output: "provider failed", isError: true };
      if (request.prompt === "error") {
        return {
          output: "StructuredOutputMismatchError: invalid",
          isError: true,
        };
      }
      return { output: "skipped output", isError: false };
    });
    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent",
        runId: "wf-no-null-cache",
        signal: new AbortController().signal,
        runLog: memory.runLog,
        onAgentController: (agentId, agentController) => {
          if (agentId.endsWith("-3")) agentController?.abort(WORKFLOW_AGENT_SKIP_REASON);
        },
      });

      await expect(bridge.agent("null")).resolves.toBeNull();
      await expect(bridge.agent("error", { schema: {} })).rejects.toThrow(
        "StructuredOutputMismatchError",
      );
      await expect(bridge.agent("skip")).resolves.toBeNull();
      expect(memory.storedRecords.filter((entry) => entry.type === "result")).toEqual([]);
      expect(memory.storedRecords.filter((entry) => entry.type === "started")).toHaveLength(3);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });
});

describe("Multi-provider runtime boundary", () => {
  it("keeps an agent that names no route on its parent's route in either state", () => {
    setCredentialsLoaderForTests(
      () => ({ codex: { accessToken: "test" } }) as unknown as CredentialsBundle,
    );
    try {
      for (const multiProvider of [false, true]) {
        const resolved = resolveWorkflowAgentModelContextDetailed(ctx(multiProvider));
        expect(resolved).toMatchObject({
          ok: true,
          ctx: { provider: "codex", model: "gpt-6.1-terra" },
        });
      }
    } finally {
      setCredentialsLoaderForTests(null);
    }
  });
});

describe("degradedRouting formatting", () => {
  it("formats degradedRouting in formatWorkflowTaskOutput", () => {
    const { formatWorkflowTaskOutput } = require("../../store/output.ts");
    const fakeTask = {
      title: "Test Workflow",
      workflowName: "test-wf",
      workflowRunId: "wf-123",
      status: "completed",
      logs: [],
      degradedRouting: ["Fewer workers available", "Fallback to default"],
    };
    const output = formatWorkflowTaskOutput(fakeTask);
    expect(output).toContain("Degraded Routing:");
    expect(output).toContain("- Fewer workers available");
    expect(output).toContain("- Fallback to default");
  });
});

describe("bridge inherited route quota refusal", () => {
  beforeEach(() => {
    clearRoutingUsage();
    clearProviderCooldowns();
    setCredentialsLoaderForTests(
      () => ({ codex: { accessToken: "test" } }) as unknown as CredentialsBundle,
    );
    // The refusal is re-checked on a fresh usage read; this one fails, so the observed exhaustion stands.
    setQuotaRefresherForTests("codex", {
      fetch: async () => {
        throw new Error("usage unavailable");
      },
      apply: () => {},
    });
  });

  afterEach(() => {
    setQuotaRefresherForTests("codex", null);
    resetQuotaRefreshMetaForTests();
    setWorkflowForkRunnerForTests(null);
    setCredentialsLoaderForTests(null);
    clearRoutingUsage();
    clearProviderCooldowns();
  });

  it("attributes a rejected pin to its requested route rather than its parent", async () => {
    setCredentialsLoaderForTests(() => ({ zai: { apiKey: "fixture-key" } }));
    setRoutingUsage("zai", { trackingStatus: "tracked", balanceStatus: "exhausted" });
    const events: WorkflowAgentEvent[] = [];
    const { runLog, storedRecords } = memoryRunLog();
    let dispatches = 0;
    setWorkflowForkRunnerForTests(async () => {
      dispatches += 1;
      return { output: "unexpected dispatch", isError: false };
    });
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctxWith("codex", "gpt-6.1-sol", true),
      parentToolCallId: "parent-tool-call",
      runId: "wf-rejected-pin-route",
      signal: new AbortController().signal,
      onAgentEvent: (event) => events.push(event),
      runLog,
    });

    await expect(
      bridge.agent("inspect the fixture", { provider: "zai", model: "glm-5.3", effort: "high" }),
    ).rejects.toThrow('provider "zai"');
    expect(dispatches).toBe(0);
    const failed = events.findLast((event) => event.state === "error");
    expect(failed?.route).toEqual({ provider: "zai", model: "glm-5.3" });
    expect(failed?.model).toBe("GLM-5.3");
    expect(storedRecords.find((record) => record.type === "failed")).toMatchObject({
      route: { provider: "zai", model: "glm-5.3" },
    });
  });

  it("rejects an agent launch when the inherited provider is exhausted", async () => {
    setRoutingUsage("codex", {
      trackingStatus: "tracked",
      utilizationPct: 40,
      balanceStatus: "exhausted",
    });
    let dispatchCount = 0;
    setWorkflowForkRunnerForTests(async () => {
      dispatchCount += 1;
      return { output: "unexpected dispatch", isError: false };
    });
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(false),
      parentToolCallId: "parent-tool-call",
      runId: "wf-inherited-quota",
      signal: new AbortController().signal,
    });

    const rejection = bridge.agent("test prompt");
    await expect(rejection).rejects.toThrow('QuotaExhaustedError: provider "codex"');
    await expect(rejection).rejects.toThrow("Choose another model from the current provider");
    await expect(rejection).rejects.not.toThrow("provider/model");
    expect(dispatchCount).toBe(0);
  });
});

describe("bridge error throwing / no fallback on schema/tool errors", () => {
  it("throws VM safe errors for subagent execution errors", async () => {
    setWorkflowForkRunnerForTests(async () => {
      return {
        output: "StructuredOutputMismatchError: Schema validation failed. missing fields",
        isError: true,
      };
    });

    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-test-run",
      signal,
    });

    let threw = false;
    try {
      await bridge.agent("test prompt", { label: "test", schema: {} });
    } catch (e) {
      threw = true;
      expect((e as Error).message).toContain("StructuredOutputMismatchError");
    }
    expect(threw).toBe(true);

    setWorkflowForkRunnerForTests(null);
  });

  it("resolves a terminal API/provider failure to null so the script continues", async () => {
    setWorkflowForkRunnerForTests(async () => {
      return {
        output:
          'fork error: HTTP 429 from /v1/messages: {"error":{"type":"rate_limit_error","message":"Rate limited"}}',
        isError: true,
      };
    });

    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-apierr-run",
      signal,
    });

    // Sequential `await agent()` must NOT throw on a dead agent — the
    // documented contract returns null and later phases still dispatch.
    const first = await bridge.agent("doomed prompt", { label: "p1" });
    expect(first).toBeNull();

    setWorkflowForkRunnerForTests(async () => ({
      output: "phase-2 ran",
      isError: false,
    }));
    const second = await bridge.agent("next phase", { label: "p2" });
    expect(second).toBe("phase-2 ran");

    setWorkflowForkRunnerForTests(null);
  });

  it("resolves a fatal content-idle error to null without a workflow retry", async () => {
    let attempts = 0;
    setWorkflowForkRunnerForTests(async () => {
      attempts += 1;
      return {
        output:
          "fork error: content stream idle 600000ms — aborting (live connection, no model output)",
        isError: true,
      };
    });

    try {
      const bridge = await createWorkflowSubagentBridge({
        ctx: ctx(),
        parentToolCallId: "parent-tool-call",
        runId: "wf-content-idle-run",
        signal: new AbortController().signal,
      });

      await expect(bridge.agent("wedged prompt", { label: "content idle" })).resolves.toBeNull();
      expect(attempts).toBe(1);
    } finally {
      setWorkflowForkRunnerForTests(null);
    }
  });

  it("treats a manual workflow close as cancellation, not a missing-output error", async () => {
    const controller = new AbortController();
    setWorkflowForkRunnerForTests(async () => {
      // Simulate the user closing the workflow while a schema agent is in-flight:
      // the fork returns aborted, with no structured output.
      controller.abort();
      return { output: "partial", isError: false };
    });

    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-abort-run",
      signal: controller.signal,
    });

    let message = "";
    try {
      await bridge.agent("test prompt", { label: "test", schema: {} });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("Workflow was aborted");
    expect(message).not.toContain("StructuredOutputMissingError");

    setWorkflowForkRunnerForTests(null);
  });
});

describe("bridge.parallel", () => {
  it("throws immediately on a non-function slot instead of resolving it to null", async () => {
    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-parallel-typeerror",
      signal,
    });

    let ran = false;
    const thunks = [
      () => {
        ran = true;
        return Promise.resolve("ok");
      },
      Promise.resolve("a promise, not a thunk"),
    ];

    await expect(bridge.parallel(thunks)).rejects.toMatchObject({
      name: "TypeError",
      message: "parallel() expects an array of functions; slot 1 is object.",
    });
    // Validation runs up front — no slot dispatches before the throw.
    expect(ran).toBe(false);
  });

  it("names the offending slot and its typeof for primitives too", async () => {
    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-parallel-typeerror-2",
      signal,
    });

    await expect(bridge.parallel([() => Promise.resolve(1), "not a function", 42])).rejects.toThrow(
      "parallel() expects an array of functions; slot 1 is string",
    );
  });

  it("still resolves a thrown thunk to null (unaffected by the type-validation change)", async () => {
    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-parallel-throw",
      signal,
    });

    const results = await bridge.parallel([
      () => Promise.resolve("ok"),
      () => {
        throw new Error("boom");
      },
    ]);
    expect(results).toEqual(["ok", null]);
  });
});

describe("bridge.pipeline", () => {
  it("throws immediately on a non-function stage, before running any item", async () => {
    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-pipeline-typeerror",
      signal,
    });

    let stage1Ran = false;
    const stage1 = (v: unknown) => {
      stage1Ran = true;
      return v;
    };

    await expect(
      bridge.pipeline(["a", "b"], stage1, null as unknown as (v: unknown) => unknown),
    ).rejects.toMatchObject({
      name: "TypeError",
      message: "pipeline() expects a function for each stage; stage 1 is object.",
    });
    expect(stage1Ran).toBe(false);
  });

  it("short-circuits remaining stages for an item whose stage resolves to null; other items unaffected", async () => {
    const signal = new AbortController().signal;
    const bridge = await createWorkflowSubagentBridge({
      ctx: ctx(),
      parentToolCallId: "parent-tool-call",
      runId: "wf-pipeline-null-shortcircuit",
      signal,
    });

    const stage2Calls: unknown[] = [];
    const stage1 = (v: string) => (v === "skip" ? null : `${v}-s1`);
    const stage2 = (v: unknown) => {
      stage2Calls.push(v);
      return `${v}-s2`;
    };

    const results = await bridge.pipeline(["keep", "skip"], stage1, stage2);

    expect(results).toEqual(["keep-s1-s2", null]);
    // stage2 only ran for the item that survived stage1 — the "skip" item's
    // remaining stages were skipped entirely, not called with null.
    expect(stage2Calls).toEqual(["keep-s1"]);
  });
});
