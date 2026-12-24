import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readWorkflowRevision } from "@/engine/background/workflows/runtime/history/paths.ts";
import { WorkflowRunLedger } from "@/engine/background/workflows/runtime/history/run-ledger.ts";
import {
  launchWorkflow,
  waitForWorkflowSettlement,
} from "@/engine/background/workflows/runtime/launch/launcher.ts";
import {
  getWorkflowTask,
  resetWorkflowTasksForTests,
  subscribeWorkflowCompletion,
} from "@/engine/background/workflows/runtime/store/store.ts";
import type { WorkflowTaskLifecycle } from "@/engine/background/workflows/runtime/store/types.ts";
import { setWorkflowForkRunnerForTests } from "@/engine/background/workflows/runtime/subagent/agent-execution.ts";
import {
  saveWorkflowTaskDecisions,
  validateWorkflowDecisionRoute,
} from "@/engine/background/workflows/runtime/task-decisions.ts";
import { defaultEffortForModel } from "@/engine/model/catalog.ts";
import { availableModelListing } from "@/engine/model/facts/available-models.ts";
import { setCredentialsLoaderForTests } from "@/engine/model/facts/provider-usability.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import {
  clearRoutingUsage,
  clearUsageLimits,
  setRoutingUsage,
} from "@/engine/session/usage/limits.ts";
import { clearProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { registerWorkflowRecoverySession } from "@/kernel/channels/workflow-tasks.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { stripAnsi } from "@/terminal-runtime";
import { createWorkflowsPanel } from "@/ui/panels/workflows/string-view.ts";

registerAllProviders();
let home: string;
let config: string | undefined;
let ephemeral: string | undefined;
let context: RequestContext;
const script = (body: string) =>
  `export const meta={name:'fixture',description:'Offline workflow fixture'};\n${body}`;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "workflow-launch-"));
  config = process.env.OTHERSIDE_CONFIG_DIR;
  ephemeral = process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(home, "config");
  process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = join(home, "sessions");
  context = {
    provider: "codex",
    model: "gpt-6.1-terra",
    effort: "high",
    permissionMode: "default",
    multiProvider: true,
    sessionId: "session-a",
    cwd: home,
  };
  setCredentialsLoaderForTests(() => ({
    codex: { accessToken: "fixture", refreshToken: "fixture", expiresAt: 9999999999999 },
  }));
  clearRoutingUsage();
  clearUsageLimits();
  clearProviderCooldowns();
  setRoutingUsage("codex", { trackingStatus: "untracked", balanceStatus: "unknown" });
});
afterEach(async () => {
  setWorkflowForkRunnerForTests(null);
  setCredentialsLoaderForTests(null);
  resetWorkflowTasksForTests();
  if (config === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = config;
  if (ephemeral === undefined) delete process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR;
  else process.env.OTHERSIDE_EPHEMERAL_SESSIONS_DIR = ephemeral;
  await rm(home, { recursive: true, force: true });
});
async function launch(input: unknown, ctx = context) {
  const outcome = await launchWorkflow(input, ctx, "fixture");
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.result;
}
async function done(taskId: string): Promise<WorkflowTaskLifecycle> {
  const task = getWorkflowTask(taskId);
  if (task && task.status !== "running") return task;
  return new Promise((resolve) => {
    const unsubscribe = subscribeWorkflowCompletion((task) => {
      if (task.id === taskId) {
        unsubscribe();
        resolve(task);
      }
    });
  });
}
test("another session resolves the original journal and a cache-only attempt costs zero", async () => {
  let calls = 0;
  setWorkflowForkRunnerForTests(async (request) => {
    calls++;
    request.sink?.({ kind: "fork_usage", forkId: "fixture", inputTokens: 0, outputTokens: 100 });
    return { output: "complete", isError: false };
  });
  const first = await launch({ script: script("return await agent('complete')") });
  await done(first.taskId);
  const resumed = await launch(
    { scriptPath: first.scriptPath, resumeFromRunId: first.runId },
    { ...context, sessionId: "session-b" },
  );
  const task = await done(resumed.taskId);
  expect(resumed.transcriptDir).toBe(first.transcriptDir);
  expect(calls).toBe(1);
  expect(task.totalTokens).toBe(100);
  expect(task.attemptUsage).toEqual([]);
  expect(
    task.workflowProgress.some((event) => event.type === "workflow_agent" && event.cached),
  ).toBe(true);
});
test("an unknown run fails rather than silently starting a fresh one", async () => {
  const result = await launchWorkflow(
    { script: script("return 'unused'"), resumeFromRunId: "wf_missing-fixture" },
    context,
    "fixture",
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain("Unknown workflow run");
});
test("source revisions survive edits and omitted arguments remain undefined", async () => {
  const original = script("return {type:typeof args,isNull:args===null}");
  const first = await launch({ script: original });
  expect((await done(first.taskId)).result).toEqual({ type: "undefined", isNull: false });
  const second = await launch({ script: script("return 'edited'"), resumeFromRunId: first.runId });
  await done(second.taskId);
  const events = (await new WorkflowRunLedger(first.transcriptDir).recoverIndex()).events;
  const revisions = events.filter(
    (event) => event.type === "attempt_started" || event.type === "attempt_resumed",
  );
  expect(revisions).toHaveLength(2);
  expect(await readWorkflowRevision(first.transcriptDir, revisions[0]!.revision!)).toBe(original);
  expect(await readFile(second.scriptPath, "utf8")).toContain("edited");
});
test("a removed child source is restored from its pinned revision", async () => {
  let calls = 0;
  setWorkflowForkRunnerForTests(async () => {
    calls++;
    return { output: "child complete", isError: false };
  });
  const child = join(home, "child.js");
  await writeFile(child, script("return await agent('child')"));
  const first = await launch({
    script: script(`return await workflow({scriptPath:${JSON.stringify(child)}})`),
  });
  expect((await done(first.taskId)).result).toBe("child complete");
  await rm(child);
  const resumed = await launch({ scriptPath: first.scriptPath, resumeFromRunId: first.runId });
  expect((await done(resumed.taskId)).result).toBe("child complete");
  expect(calls).toBe(1);
});
async function refusedRun() {
  setWorkflowForkRunnerForTests(async (request) =>
    request.prompt === "healthy"
      ? { output: "saved", isError: false }
      : { output: "refused fixture", isError: true, stopReason: "refusal" },
  );
  const run = await launch({
    script: script(
      "return await parallel(['healthy','first','second','third'].map(prompt=>()=>agent(prompt)))",
    ),
  });
  await done(run.taskId);
  await waitForWorkflowSettlement(run.taskId);
  const index = await new WorkflowRunLedger(run.transcriptDir).recoverIndex();
  const order = new Map(
    getWorkflowTask(run.taskId)?.workflowProgress.flatMap((entry) =>
      entry.type === "workflow_agent" && entry.taskId ? [[entry.taskId, entry.index] as const] : [],
    ) ?? [],
  );
  const failures = index.events
    .filter((event) => event.type === "failed")
    .sort((left, right) => (order.get(left.taskId!) ?? 0) - (order.get(right.taskId!) ?? 0));
  expect(failures).toHaveLength(3);
  return { run, index, failures };
}

test("durable multi-task decisions reroute only failures and skip without dispatch across sessions", async () => {
  const { run, failures, index } = await refusedRun();
  const route = { provider: "codex" as const, model: "gpt-6-luna" };
  const entries = [
    ...failures
      .slice(0, 2)
      .map((event) => ({ taskId: event.taskId!, decision: { action: "retry" as const, route } })),
    { taskId: failures[2]!.taskId!, decision: { action: "skip" as const } },
    {
      taskId: [...index.outputsByCacheKey.keys()][0]!,
      decision: { action: "retry" as const, route },
    },
  ];
  expect(
    await saveWorkflowTaskDecisions({
      runId: run.runId,
      entries,
      ctx: { ...context, sessionId: "session-b" },
    }),
  ).toBe(3);
  const calls: { prompt: string; model: string }[] = [];
  setWorkflowForkRunnerForTests(async (request) => {
    calls.push({ prompt: request.prompt, model: request.ctx.model });
    return { output: "retried", isError: false };
  });
  const resumed = await launch(
    { resumeFromRunId: run.runId },
    { ...context, sessionId: "session-b" },
  );
  const result = await done(resumed.taskId);
  expect(calls.map((call) => call.prompt).sort()).toEqual(["first", "second"]);
  expect(calls.every((call) => call.model === "gpt-6-luna")).toBe(true);
  expect(result.result).toEqual(["saved", "retried", "retried", null]);
  expect(result.agentCount).toBe(4);
  const recovered = await new WorkflowRunLedger(run.transcriptDir).recoverIndex();
  expect(
    recovered.events.findLast((event) => event.type === "task_decision")?.decisions,
  ).toHaveLength(3);
  expect(
    recovered.events.filter(
      (event) =>
        event.type === "dispatched" &&
        event.data &&
        typeof event.data === "object" &&
        "userDecision" in event.data,
    ),
  ).toHaveLength(2);
  const again = await launch({ resumeFromRunId: run.runId });
  expect((await done(again.taskId)).result).toEqual(["saved", "retried", "retried", null]);
  expect(calls).toHaveLength(2);
});

test("decision validation rejects forbidden pins and unsupported effort before any write", async () => {
  const { run } = await refusedRun();
  const route = { provider: "codex" as const, model: "gpt-6-luna" };
  expect(() =>
    validateWorkflowDecisionRoute(
      { ...context, multiProvider: false },
      { provider: "zai", model: "glm-5.3" },
    ),
  ).toThrow("active provider");
  expect(() => validateWorkflowDecisionRoute(context, { ...route, model: "missing" })).toThrow(
    "no longer available",
  );
  const recovered = await new WorkflowRunLedger(run.transcriptDir).recoverIndex();
  expect(recovered.events.filter((event) => event.type === "task_decision")).toEqual([]);
});

test("a committed success wins over a durable retry or skip decision", async () => {
  let calls = 0;
  setWorkflowForkRunnerForTests(async () => {
    calls++;
    return { output: "first success", isError: false };
  });
  const run = await launch({ script: script("return await agent('preserved')") });
  await done(run.taskId);
  const ledger = new WorkflowRunLedger(run.transcriptDir);
  const index = await ledger.recoverIndex();
  const taskId = [...index.outputsByCacheKey.keys()][0]!;
  expect(
    await saveWorkflowTaskDecisions({
      runId: run.runId,
      ctx: context,
      entries: [
        {
          taskId,
          decision: { action: "retry", route: { provider: "codex", model: "gpt-6-luna" } },
        },
      ],
    }),
  ).toBe(0);
  await ledger.storeRecord({
    type: "task_decision",
    eventId: "late-user-decision",
    decisions: [{ taskId, decision: { action: "skip" } }],
  });
  const resumed = await launch({ resumeFromRunId: run.runId });
  expect((await done(resumed.taskId)).result).toBe("first success");
  expect(calls).toBe(1);
});

test("same-route retry records the original effective route", async () => {
  const { run, failures } = await refusedRun();
  await saveWorkflowTaskDecisions({
    runId: run.runId,
    ctx: context,
    entries: [{ taskId: failures[0]!.taskId!, decision: { action: "retry" } }],
  });
  const recovered = await new WorkflowRunLedger(run.transcriptDir).recoverIndex();
  expect(
    recovered.events.findLast((event) => event.type === "task_decision")?.decisions?.[0]?.decision,
  ).toMatchObject({ action: "retry", route: { provider: "codex", model: "gpt-6.1-terra" } });
});

test("panel marks two failures, chooses a model and effort, skips the third and resumes", async () => {
  const { run } = await refusedRun();
  let resumeTask: string | undefined;
  const unregister = registerWorkflowRecoverySession({
    context: () => context,
    resume: async (runId) => {
      const resumed = await launch({ resumeFromRunId: runId });
      resumeTask = resumed.taskId;
      return resumed.taskId;
    },
  });
  const panel = createWorkflowsPanel(() => {}, {
    cwd: home,
    sessionId: context.sessionId,
    initialDetailItemId: run.taskId,
  });
  let notify: (() => void) | undefined;
  panel.mount?.({ requestRender: () => notify?.(), pushFocus: () => {}, popFocus: () => {} });
  const text = () => panel.render(110).map(stripAnsi).join("\n");
  const press = (sequence: string, name = sequence) =>
    panel.handleKey?.({
      kind: "key",
      sequence,
      name,
      ctrl: false,
      meta: false,
      fn: false,
      shift: false,
      option: false,
      super: false,
      raw: sequence,
      isPasted: false,
    });
  async function waitForText(fragment: string) {
    if (text().includes(fragment)) return;
    await new Promise<void>((resolve) => {
      notify = () => {
        if (text().includes(fragment)) {
          notify = undefined;
          resolve();
        }
      };
    });
  }
  try {
    press("d");
    expect(text()).toContain("Failed tasks");
    press(" ", "space");
    press("", "down");
    press(" ", "space");
    expect(text()).toContain("2 marked");
    press("m");
    expect(text()).toContain("Retry with model");
    const listing = availableModelListing().flatMap((group) =>
      group.models.map((model) => ({ provider: group.provider, model: model.id })),
    );
    const selected = listing[0]!;
    press("", "return");
    expect(text()).toContain("Effort");
    press("", "return");
    expect(text()).toContain("Confirm task decisions");
    press("", "return");
    await waitForText("2 decisions committed");
    press("", "down");
    press("", "down");
    press("k");
    press("", "return");
    await waitForText("1 decisions committed");
    const decisionRows = (
      await new WorkflowRunLedger(run.transcriptDir).recoverIndex()
    ).events.filter((event) => event.type === "task_decision");
    expect(decisionRows[0]?.decisions).toHaveLength(2);
    expect(decisionRows[0]?.decisions?.[0]?.decision).toMatchObject({
      action: "retry",
      route: { ...selected, effort: defaultEffortForModel(selected) },
    });
    expect(decisionRows[1]?.decisions?.[0]?.decision).toEqual({ action: "skip" });
    const calls: string[] = [];
    setWorkflowForkRunnerForTests(async (request) => {
      calls.push(request.prompt);
      return { output: "recovered", isError: false };
    });
    press("", "return");
    await new Promise<void>((resolve) => {
      if (resumeTask) return resolve();
      notify = () => {
        if (resumeTask) {
          notify = undefined;
          resolve();
        }
      };
    });
    await done(resumeTask!);
    expect(calls.sort()).toEqual(["first", "second"]);
    expect(text()).toContain("3/4 · 1 skipped");
    expect(text()).not.toContain("✘ Agents");
    expect(text()).toContain("– third  · skipped");
  } finally {
    panel.unmount?.();
    unregister();
  }
});

test("UTF-8 scripts exceeding the byte limit fail before launch", async () => {
  const result = await launchWorkflow(
    { script: script(`/*${"á".repeat(270000)}*/ return 'unused'`) },
    context,
    "fixture",
  );
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error).toContain("524288 bytes");
});
