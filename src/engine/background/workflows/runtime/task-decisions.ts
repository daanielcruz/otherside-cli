import { randomUUID } from "node:crypto";
import { defaultEffortForModel, effortLevelsForModel } from "@/engine/model/catalog.ts";
import { availableModelListing } from "@/engine/model/facts/available-models.ts";
import { EFFORT_LEVEL_VALUES, type EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { resolveWorkflowRun, workflowTranscriptDir } from "./history/paths.ts";
import { acquireWorkflowRunLease } from "./history/run-lease.ts";
import { type WorkflowEventRecord, WorkflowRunLedger } from "./history/run-ledger.ts";
import { getRunningWorkflowByRunId } from "./store/store.ts";

export interface WorkflowDecisionRoute {
  provider: ProviderId;
  model: string;
  effort?: EffortLevel;
}
export type WorkflowTaskDecision =
  | { action: "skip" }
  | { action: "retry"; route?: WorkflowDecisionRoute };
export interface WorkflowDecisionEntry {
  taskId: string;
  decision: WorkflowTaskDecision;
}

export function workflowDecisionIndex(
  events: WorkflowEventRecord[],
): Map<string, WorkflowTaskDecision> {
  const decisions = new Map<string, WorkflowTaskDecision>();
  for (const event of events) {
    if (event.type === "task_decision")
      for (const entry of event.decisions ?? []) decisions.set(entry.taskId, entry.decision);
  }
  return decisions;
}

export function validateWorkflowDecisionRoute(
  ctx: RequestContext,
  route: WorkflowDecisionRoute,
): void {
  const multiProvider = ctx.multiProvider === true;
  if (!multiProvider && route.provider !== ctx.provider)
    throw new Error(
      "Multi-provider is off: choose a model from the active provider or turn Multi-provider on first.",
    );
  const available = availableModelListing(multiProvider ? undefined : ctx.provider, ctx);
  if (
    !available.some(
      (group) =>
        group.provider === route.provider && group.models.some((model) => model.id === route.model),
    )
  )
    throw new Error(
      "This route is no longer available: credentials or remaining quota are missing.",
    );
  if (route.effort !== undefined && !effortLevelsForModel(route).includes(route.effort))
    throw new Error("The selected model does not support this effort level.");
}

export async function saveWorkflowTaskDecisions(input: {
  runId: string;
  entries: WorkflowDecisionEntry[];
  ctx: RequestContext;
}): Promise<number> {
  const origin = await resolveWorkflowRun(input.ctx.cwd, input.runId);
  if (!origin) throw new Error("Workflow run not found.");
  const folder = workflowTranscriptDir(origin.cwd, origin.sessionId, origin.runId);
  const live = getRunningWorkflowByRunId(input.runId);
  const lease = live ? undefined : await acquireWorkflowRunLease(folder);
  try {
    const ledger = new WorkflowRunLedger(folder);
    const index = await ledger.recoverIndex();
    const entries = new Map<string, WorkflowDecisionEntry>();
    for (const entry of input.entries) {
      if (index.outputsByCacheKey.has(entry.taskId)) continue;
      if (!index.events.some((event) => event.type === "failed" && event.taskId === entry.taskId))
        throw new Error("Select a failed task that has a durable task identity.");
      let decision = entry.decision;
      if (decision.action === "retry") {
        let route = decision.route;
        if (!route) {
          const dispatched = index.events.findLast(
            (event) => event.taskId === entry.taskId && event.type === "dispatched",
          );
          const available = availableModelListing(undefined, input.ctx);
          const provider = available.find(
            (group) => group.provider === dispatched?.route?.provider,
          )?.provider;
          if (!provider || !dispatched?.route)
            throw new Error("The original route is unavailable; use Retry with model instead.");
          const effort = EFFORT_LEVEL_VALUES.find((level) => level === dispatched.route?.effort);
          route = { provider, model: dispatched.route.model, ...(effort ? { effort } : {}) };
        }
        validateWorkflowDecisionRoute(input.ctx, route);
        const effort = route.effort ?? defaultEffortForModel(route);
        decision = { action: "retry", route: { ...route, ...(effort ? { effort } : {}) } };
      }
      entries.set(entry.taskId, { taskId: entry.taskId, decision });
    }
    if (entries.size)
      await ledger.storeRecord({
        type: "task_decision",
        eventId: randomUUID(),
        decisions: [...entries.values()],
        data: { source: "user", sessionId: input.ctx.sessionId },
      });
    return entries.size;
  } finally {
    await lease?.release();
  }
}
