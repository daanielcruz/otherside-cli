import { randomUUID } from "node:crypto";
import {
  resolveWorkflowAgentProfile,
  runForkLoopExternal,
  type SubagentResult,
  withEffortOverride,
} from "@/engine/background/subagents/dispatcher.ts";
import { resolveToolModelOverride } from "@/engine/background/subagents/fork/routing.ts";
import {
  acquireWorktreeLease,
  createWorktree,
  type Worktree,
  type WorktreeLease,
} from "@/engine/background/subagents/worktree.ts";
import { retireWorktree } from "@/engine/background/subagents/worktree-retirement.ts";
import { enforceWorkflowBudget } from "@/engine/background/workflows/runtime/budget/errors.ts";
import type { WorkflowOutputRecord } from "@/engine/background/workflows/runtime/history/run-ledger.ts";
import { cloneWorkflowBoundaryValue } from "@/engine/background/workflows/runtime/sandbox/clone.ts";
import { toSandboxError } from "@/engine/background/workflows/runtime/sandbox/errors.ts";
import {
  WORKFLOW_AGENT_RETRY_REASON,
  WORKFLOW_AGENT_SKIP_REASON,
  type WorkflowAgentAttemptReason,
} from "@/engine/background/workflows/runtime/store/types.ts";
import { createAgentTranscriptStore } from "@/engine/background/workflows/runtime/transcript/store.ts";
import { findModel } from "@/engine/model/catalog.ts";
import { decideLaunchOnFreshQuota } from "@/engine/model/facts/launch-quota.ts";
import { resolveModelPin } from "@/engine/model/facts/model-pin.ts";
import { currentProviderPlan } from "@/engine/providers/_shared/plan.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import type { ForkEventSink } from "@/kernel/std/types/events.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { WorkflowAgentFailure, type WorkflowFailureCategory } from "../failures.ts";
import { validateWorkflowDecisionRoute, workflowDecisionIndex } from "../task-decisions.ts";
import {
  agentInputFingerprint,
  deriveAgentCacheKey,
  deriveLegacyAgentCacheKey,
  legacyRouteMode,
} from "./agent-cache-key.ts";
import { deriveAgentLabel, trimWorkflowPreview } from "./agent-display.ts";
import { isPlainObject, readAgentOptions } from "./agent-options.ts";
import {
  resolveWorkflowAgentModelContextDetailed,
  workflowRouteOptionError,
} from "./agent-routing.ts";
import {
  WORKFLOW_MAX_AGENTS,
  type WorkflowAgentEvent,
  type WorkflowAgentModelContextDetail,
  type WorkflowSubagentBridgeOptions,
} from "./bridge-contract.ts";
import type { WorkflowCacheReplay } from "./cache-replay.ts";
import {
  computeWorkflowCpuCount,
  createConcurrencyGate,
  workflowConcurrencyLimit,
} from "./concurrency.ts";
import {
  runForkWithRetries,
  type WorkflowForkRequest,
  type WorkflowForkRunner,
} from "./fork-retries.ts";
import { matchLegacyAgent } from "./legacy-import.ts";
import { recoveredAgentProgress } from "./recovered-progress.ts";

const WORKFLOW_PARENT_ABORT_REASON = "workflow-abort";
const WORKFLOW_MAX_USER_RETRIES = 100;

function resultFailureCategory(result: SubagentResult): WorkflowFailureCategory {
  if (result.stopReason === "refusal") return "refusal";
  if (
    result.stopReason === "error_max_structured_output_retries" ||
    result.output?.includes("StructuredOutput")
  )
    return "schema";
  if (result.quotaExhausted) return "quota_or_routing";
  return "error";
}

const defaultForkRunner: WorkflowForkRunner = (request) =>
  runForkLoopExternal({
    ctx: { ...request.ctx, workflowAgent: true },
    name: request.name,
    body: request.body,
    allowSet: request.allowSet,
    prompt: request.prompt,
    parentToolCallId: request.parentToolCallId,
    agentId: request.agentId,
    extraDeclarations: request.extraDeclarations,
    ...(request.outputSchema !== undefined ? { outputSchema: request.outputSchema } : {}),
    ...(request.sink !== undefined ? { sink: request.sink } : {}),
    ...(request.isolation !== undefined ? { isolation: request.isolation } : {}),
    ...(request.worktreeKey !== undefined ? { worktreeKey: request.worktreeKey } : {}),
    ...(request.worktree !== undefined ? { worktree: request.worktree } : {}),
  });

let forkRunnerOverride: WorkflowForkRunner | null = null;

export function setWorkflowForkRunnerForTests(runner: WorkflowForkRunner | null): void {
  forkRunnerOverride = runner;
}

function pinnedRouteContext(
  baseCtx: RequestContext,
  provider: string,
  model: string | undefined,
): WorkflowAgentModelContextDetail {
  if (model === undefined) {
    return {
      ok: false,
      ctx: baseCtx,
      error: "InputValidationError: `provider` requires `model` to name the pinned model.",
    };
  }
  const pin = resolveModelPin(provider, model, baseCtx.provider, baseCtx);
  if (pin.ok) return { ok: true, ctx: { ...baseCtx, ...pin.resolution } };
  return {
    ok: false,
    ctx: pin.resolution ? { ...baseCtx, ...pin.resolution } : baseCtx,
    error: pin.error,
  };
}

export interface WorkflowAgentExecution {
  runAgent: (prompt: unknown, rawOptions?: unknown) => Promise<unknown>;
  agentCount: () => number;
}

export function createWorkflowAgentExecution(
  options: WorkflowSubagentBridgeOptions,
  cacheReplay: WorkflowCacheReplay,
): WorkflowAgentExecution {
  const recovered = recoveredAgentProgress(
    options.runLog?.outputsByCacheKey ?? new Map(),
    options.runLog?.events ?? [],
  );
  const decisions = workflowDecisionIndex(options.runLog?.events ?? []);
  const historical = [...new Set(recovered.values())];
  for (const event of historical) options.onAgentEvent?.(event);
  const preservedSuccesses = historical.filter((event) => event.state === "done").length;
  if (preservedSuccesses)
    options.log?.(
      `${preservedSuccesses} results preserved; plan compatibility is checked per call before dispatch. Tasks behind missing dependencies are not known yet.`,
    );
  let agentSeq = historical.length;
  let callSeq = 0;
  const explicitPositions = new Set<string>();
  let liveDispatches = new Set(
    [...(options.runLog?.dispatchesByCacheKey.values() ?? [])]
      .flat()
      .map((record) => record.agentId),
  ).size;
  const transcripts = createAgentTranscriptStore();
  const cpuCount = computeWorkflowCpuCount();
  const gate = createConcurrencyGate({
    limitFor: async (provider) =>
      workflowConcurrencyLimit(provider, await currentProviderPlan(provider), cpuCount),
  });
  const activeCacheScope = cacheReplay.activeScope;

  const runAgent = async (prompt: unknown, rawOptions?: unknown): Promise<unknown> => {
    if (options.signal.aborted) throw toSandboxError("Workflow was aborted.");
    if (typeof prompt !== "string" || prompt.length === 0) {
      throw toSandboxError("agent() requires a non-empty prompt string.");
    }
    callSeq += 1;
    let index = callSeq;
    let opts = readAgentOptions(rawOptions);
    const phaseTitle = opts.phase ?? options.getCurrentPhase?.();
    const label = opts.label ?? deriveAgentLabel(prompt, phaseTitle, index);
    // Reserve identity synchronously, before provider resolution can yield. This
    // keeps even concurrently-created calls deterministic; combinators add their
    // branch/item/stage path through AsyncLocalStorage.
    const cacheScope = activeCacheScope();
    const structuralPath = `${cacheScope.path}/agent:${opts.key === undefined ? cacheScope.callIndex : `key:${JSON.stringify(opts.key)}`}`;
    cacheScope.callIndex += 1;
    if (opts.key !== undefined) {
      if (explicitPositions.has(structuralPath))
        throw toSandboxError(`Duplicate agent key in this scope: ${opts.key}`);
      explicitPositions.add(structuralPath);
    }
    const legacyPath = `${cacheScope.legacyPath}/agent:${cacheScope.chain.callIndex++}`;
    const baseCtx: RequestContext = { ...options.ctx, abortSignal: options.signal };
    const profile = resolveWorkflowAgentProfile(opts.agentType, baseCtx);
    const toolProfile = profile.ok
      ? {
          body: profile.body,
          tools: profile.allowSet ? [...profile.allowSet].sort() : null,
          declarations: profile.extraDeclarations,
        }
      : { error: profile.error };
    const inputFingerprint = agentInputFingerprint(prompt, opts, toolProfile);
    const cacheKey = deriveAgentCacheKey(prompt, opts, structuralPath, "", toolProfile);
    const legacyKey = deriveLegacyAgentCacheKey(
      prompt,
      rawOptions,
      legacyPath,
      cacheScope.chain.prevKey,
      legacyRouteMode(baseCtx.multiProvider === true),
    );
    let cached =
      options.runLog?.outputsByCacheKey.get(cacheKey) ??
      options.runLog?.outputsByCacheKey.get(legacyKey);
    let matchedLegacyKey = legacyKey;
    if (!cached && options.runLog?.legacyInputs?.size) {
      const match = matchLegacyAgent({
        prompt,
        rawOptions,
        path: legacyPath,
        previous: cacheScope.chain.prevKey,
        inputs: options.runLog.legacyInputs,
        outputs: options.runLog.outputsByCacheKey,
        priorKeys: [
          ...options.runLog.dispatchesByCacheKey.keys(),
          ...options.runLog.outputsByCacheKey.keys(),
        ],
      });
      if (match) {
        matchedLegacyKey = match.key;
        cached = match.output;
      }
    }
    cacheScope.chain.prevKey = matchedLegacyKey;
    if (cached !== undefined) {
      const preview = trimWorkflowPreview(cached.result);
      const preserved = recovered.get(cached.key);
      options.onAgentEvent?.({
        ...preserved,
        index: preserved?.index ?? ++agentSeq,
        historical: false,
        label,
        agentId: cached.agentId,
        prompt,
        ...(phaseTitle !== undefined ? { phaseTitle } : {}),
        state: "done",
        cached: true,
        ...(preview !== undefined ? { resultPreview: preview } : {}),
      });
      if (cached.key !== cacheKey && options.runLog) {
        await options.runLog.persistRecord({
          type: "succeeded",
          taskId: cacheKey,
          attemptId: `import-${randomUUID()}`,
          agentId: cached.agentId,
          position: structuralPath,
          inputFingerprint,
          value: cached.result,
          data: { legacyKey: cached.key },
        });
      }
      return cloneWorkflowBoundaryValue(cached.result);
    }
    if (historical.length) {
      let reason = "new task";
      if (
        options.runLog?.events?.some(
          (event) =>
            event.position === structuralPath && event.inputFingerprint !== inputFingerprint,
        )
      )
        reason = "changed input";
      else if (options.runLog?.dispatchesByCacheKey.has(matchedLegacyKey)) reason = "no result";
      else if (
        [...(options.runLog?.legacyInputs?.values() ?? [])].some((input) => input.prompt === prompt)
      )
        reason = "incompatible legacy scope or options";
      options.log?.(`Resume miss ${label}: ${reason}; preserved results remain available.`);
    }
    const decision = decisions.get(cacheKey);
    if (decision?.action === "skip") {
      const attemptId = randomUUID();
      const agentId = `workflow-${options.runId}-${attemptId.slice(0, 8)}`;
      const previous = recovered.get(cacheKey);
      await options.runLog?.persistRecord({
        type: "skipped",
        taskId: cacheKey,
        attemptId,
        agentId,
        data: { source: "user", label, phaseTitle, prompt },
      });
      options.onAgentEvent?.({
        index: previous?.index ?? ++agentSeq,
        taskId: cacheKey,
        label,
        agentId,
        state: "error",
        skipped: true,
        ...(phaseTitle ? { phaseTitle } : {}),
      });
      return null;
    }
    if (decision?.action === "retry" && decision.route) {
      validateWorkflowDecisionRoute(baseCtx, decision.route);
      const { provider: _provider, model: _model, effort: _effort, ...semanticOptions } = opts;
      opts = {
        ...semanticOptions,
        model: decision.route.model,
        ...(baseCtx.multiProvider === true ? { provider: decision.route.provider } : {}),
        ...(decision.route.effort ? { effort: decision.route.effort } : {}),
      };
    }
    if (options.budget) enforceWorkflowBudget(options.budget);
    const attemptId = randomUUID();
    index = recovered.get(cacheKey)?.index ?? ++agentSeq;
    const agentId = `workflow-${options.runId}-${attemptId.slice(0, 8)}-${index}`;
    const optionError = workflowRouteOptionError(baseCtx, opts);
    // An explicit (provider, model) pin is literal: if unavailable, the call fails.
    const resolveContext = (): WorkflowAgentModelContextDetail => {
      if (optionError !== undefined) return { ok: false, ctx: baseCtx, error: optionError };
      if (opts.provider !== undefined) {
        return pinnedRouteContext(baseCtx, opts.provider, opts.model);
      }
      if (opts.model !== undefined) {
        const explicitModel = resolveToolModelOverride(baseCtx, opts.model);
        return explicitModel.ok
          ? { ok: true, ctx: explicitModel.ctx }
          : { ok: false, ctx: baseCtx, error: explicitModel.error };
      }
      return resolveWorkflowAgentModelContextDetailed(baseCtx);
    };
    const resolved = await decideLaunchOnFreshQuota(resolveContext, options.signal);
    const selectedCtx = resolved.ctx;
    const agentCtx: RequestContext = withEffortOverride(selectedCtx, opts.effort);
    const modelDisplay =
      findModel({ provider: agentCtx.provider, model: agentCtx.model })?.displayName ??
      agentCtx.model;
    let signInId: WorkflowAgentEvent["signInId"];
    let agentOutputTokens = 0;
    let displayFailureCategory: WorkflowFailureCategory | undefined;

    const emit = (
      state: WorkflowAgentEvent["state"],
      extra?: Partial<WorkflowAgentEvent>,
    ): void => {
      const transcript = transcripts.get(agentId);
      const lastCall = transcript?.toolCalls.at(-1);
      const meterTotal = options.meter?.spent();
      options.onAgentEvent?.({
        index,
        taskId: cacheKey,
        ...(displayFailureCategory ? { failureCategory: displayFailureCategory } : {}),
        label,
        agentId,
        prompt,
        ...(phaseTitle !== undefined ? { phaseTitle } : {}),
        route: { provider: agentCtx.provider, model: agentCtx.model },
        provider: agentCtx.provider,
        model: modelDisplay,
        ...(signInId !== undefined ? { signInId } : {}),
        state,
        ...(transcript !== undefined ? { transcript } : {}),
        ...(lastCall !== undefined
          ? { lastToolName: lastCall.name, lastToolSummary: lastCall.summary }
          : {}),
        ...(agentOutputTokens > 0 ? { tokens: agentOutputTokens } : {}),
        ...(meterTotal !== undefined && meterTotal > 0 ? { totalTokens: meterTotal } : {}),
        ...(opts.agentType !== undefined ? { agentType: opts.agentType } : {}),
        ...(opts.isolation !== undefined ? { isolation: opts.isolation } : {}),
        ...(extra !== undefined ? extra : {}),
      });
    };

    if (options.runLog && cacheKey !== undefined) {
      const priorStarts =
        options.runLog.dispatchesByCacheKey.get(cacheKey) ??
        options.runLog.dispatchesByCacheKey.get(legacyKey);
      if (
        priorStarts !== undefined &&
        priorStarts.length > 0 &&
        !options.runLog.outputsByCacheKey.has(cacheKey)
      ) {
        options.log?.(
          `respawning agent "${label}" — previous attempt started but never completed (${priorStarts.length})`,
        );
      }
    }

    // Announce the agent before asking for a slot, so a fleet larger than the
    // concurrency limit shows every member waiting instead of only the few that
    // fit. The second emit is what turns the row from queued into running.
    emit("start", { queued: true });
    await gate.acquire(agentCtx.provider);
    let emittedError = false;
    let committedSuccess = false;
    let terminalFailureRecorded = false;
    let failureCategory: WorkflowFailureCategory = "error";
    const recordTerminalFailure = async (message: string): Promise<void> => {
      if (terminalFailureRecorded || committedSuccess) return;
      terminalFailureRecorded = true;
      displayFailureCategory = failureCategory;
      await options.runLog?.persistRecord({
        type: "failed",
        taskId: cacheKey,
        attemptId,
        agentId,
        category: failureCategory,
        retryable: failureCategory === "quota_or_routing" || failureCategory === "cancelled",
        message,
        route: { provider: agentCtx.provider, model: agentCtx.model },
        data: { label, phaseTitle, prompt },
      });
      options.recordFailure?.(`${label}: ${message}`);
    };
    let releaseBudget: (() => void) | undefined;
    let usageSequence = 0;
    let usageWrites: Promise<void> = Promise.resolve();
    // A worktree-isolated agent owns ONE physical worktree for its whole logical
    // life: created before the retry loop, reused across every throttle/stall
    // attempt, and torn down once in the finally — after the journal result is
    // durable. Per-attempt cleanup would delete a clean tree between retries (so
    // a retry ran against drifted source) and drop the snapshot before the result
    // was recorded (so a crash-resume rebuilt from whatever the source held then).
    let managedWorktree: Worktree | null = null;
    let worktreeLease: WorktreeLease | null = null;
    try {
      if (options.signal.aborted) throw toSandboxError("Workflow was aborted.");
      emit("start");
      if (!resolved.ok) {
        failureCategory = "quota_or_routing";
        throw toSandboxError(resolved.error);
      }
      if (!profile.ok) throw toSandboxError(profile.error);
      if (options.budget) enforceWorkflowBudget(options.budget);
      releaseBudget = options.budget?.reserve?.();
      if (liveDispatches >= WORKFLOW_MAX_AGENTS)
        throw toSandboxError(`Workflow exceeded the ${WORKFLOW_MAX_AGENTS}-agent cap.`);
      liveDispatches++;
      if (opts.isolation === "worktree") {
        managedWorktree = await createWorktree(
          agentCtx.cwd,
          `workflow-${options.runId}-${cacheKey.slice(3)}`,
        );
        if (managedWorktree === null) {
          throw toSandboxError(
            "worktree isolation: failed to create or reuse the requested worktree",
          );
        }
        worktreeLease = await acquireWorktreeLease(managedWorktree.path);
      }
      // Record the dispatch before the fork so a crash mid-run is distinguishable
      // from a key that was never attempted.
      if (options.runLog && cacheKey !== undefined) {
        await options.runLog.persistRecord({
          type: "started",
          key: cacheKey,
          agentId,
        });
        await options.runLog.persistRecord({
          type: "dispatched",
          taskId: cacheKey,
          attemptId,
          agentId,
          position: structuralPath,
          inputFingerprint,
          route: {
            provider: agentCtx.provider,
            model: agentCtx.model,
            ...(agentCtx.effort ? { effort: agentCtx.effort } : {}),
          },
          requestedRoute: rawOptions,
          data: { userDecision: decision },
        });
      }
      const runFork = forkRunnerOverride ?? options.runFork ?? defaultForkRunner;
      const meter = options.meter;
      const liveSink: ForkEventSink = (event) => {
        if (event.kind === "fork_start") {
          if (event.provider !== agentCtx.provider || event.model !== agentCtx.model) return;
          signInId = event.signInId;
          emit("start");
          return;
        }
        if (event.kind === "fork_usage") {
          if (event.isSnapshot) return;
          meter?.add(event.outputTokens);
          if (Number.isFinite(event.outputTokens) && event.outputTokens > 0) {
            const tokens = Math.floor(event.outputTokens);
            agentOutputTokens += tokens;
            const eventId = `${attemptId}:usage:${++usageSequence}`;
            const route = {
              provider: event.provider ?? agentCtx.provider,
              model: event.model ?? agentCtx.model,
            };
            usageWrites = usageWrites.then(async () => {
              await options.runLog?.persistRecord({
                type: "usage_delta",
                eventId,
                taskId: cacheKey,
                attemptId,
                agentId,
                tokens,
                route,
              });
              options.onUsage?.({ eventId, ...route, outputTokens: tokens });
            });
            void usageWrites.catch(() => undefined);
          }
          emit("start");
          return;
        }
        if (event.kind === "fork_tool_dispatch_start") {
          transcripts.recordToolCall({
            agentId,
            name: event.toolName,
            toolInput: event.input,
          });
          emit("start");
          return;
        }
        if (event.kind === "fork_text_delta") {
          transcripts.appendText(agentId, event.text);
          return;
        }
        if (event.kind === "fork_stream_reset") {
          transcripts.discardText(agentId, event.discardedChars);
          return;
        }
        if (event.kind === "fork_complete") {
          transcripts.finalize(agentId, event.output);
        }
      };
      let forkOutcome: {
        result: SubagentResult;
        attempt: number;
        lastAttemptReason?: WorkflowAgentAttemptReason;
      } | null = null;
      let userRetries = 0;
      while (forkOutcome === null) {
        const agentController = new AbortController();
        const onParentAbort = (): void => agentController.abort(WORKFLOW_PARENT_ABORT_REASON);
        if (options.signal.aborted) agentController.abort(WORKFLOW_PARENT_ABORT_REASON);
        else
          options.signal.addEventListener("abort", onParentAbort, {
            once: true,
          });
        options.onAgentController?.(agentId, agentController);
        try {
          transcripts.begin(agentId, prompt);
          const forkRequest: WorkflowForkRequest = {
            // Sub-agents reason for real (effort inherited unless overridden), but
            // their reasoning summary is dropped where the provider can decouple it
            // so it is neither relayed to the parent nor accumulated as a re-sent
            // transcript. The parent reasons over the agent's output, not its
            // thinking.
            ctx: {
              ...agentCtx,
              abortSignal: agentController.signal,
              suppressThinkingSummary: true,
            },
            name: opts.agentType ?? "workflow-agent",
            body: profile.body,
            allowSet: profile.allowSet,
            extraDeclarations: profile.extraDeclarations,
            prompt,
            parentToolCallId: options.parentToolCallId,
            agentId,
            ...(isPlainObject(opts.schema) ? { outputSchema: opts.schema } : {}),
            ...(opts.isolation !== undefined ? { isolation: opts.isolation } : {}),
            // The owner-created worktree, reused verbatim across every retry.
            ...(managedWorktree !== null ? { worktree: managedWorktree } : {}),
            sink: liveSink,
          };
          const outcome = await runForkWithRetries(runFork, forkRequest, agentController.signal);
          const controlReason = agentController.signal.reason;
          if (!options.signal.aborted && controlReason === WORKFLOW_AGENT_SKIP_REASON) {
            await options.runLog?.persistRecord({
              type: "skipped",
              taskId: cacheKey,
              attemptId,
              agentId,
            });
            emit("error", { skipped: true });
            return null;
          }
          if (
            !options.signal.aborted &&
            controlReason === WORKFLOW_AGENT_RETRY_REASON &&
            userRetries < WORKFLOW_MAX_USER_RETRIES
          ) {
            userRetries += 1;
          } else {
            forkOutcome = outcome;
          }
        } finally {
          options.signal.removeEventListener("abort", onParentAbort);
          options.onAgentController?.(agentId, null);
        }
      }
      const { result, attempt, lastAttemptReason } = forkOutcome;
      const attemptExtra =
        attempt > 1
          ? lastAttemptReason !== undefined
            ? { attempt, lastAttemptReason }
            : { attempt }
          : {};
      if (result.isError || result.stopReason === "refusal") {
        failureCategory = resultFailureCategory(result);
        if (options.signal.aborted) {
          const preview = trimWorkflowPreview(result.output);
          emit("error", {
            stopped: true,
            ...attemptExtra,
            ...(preview !== undefined ? { resultPreview: preview } : {}),
          });
          emittedError = true;
          throw toSandboxError("Workflow was aborted.");
        }
        await recordTerminalFailure(result.output);
        const errorPreview = trimWorkflowPreview(result.output);
        emit("error", {
          ...attemptExtra,
          ...(errorPreview !== undefined ? { resultPreview: errorPreview } : {}),
        });
        emittedError = true;
        // Schema failures always throw. Scripts that own provider fallback can
        // request terminal errors too; other scripts keep the null-result contract.
        if (result.stopReason === "error_max_structured_output_retries") {
          throw toSandboxError(
            `StructuredOutputMismatchError: Schema validation failed. ${result.output}`,
          );
        }
        if (failureCategory === "schema" && result.output?.includes("StructuredOutput")) {
          throw toSandboxError(`StructuredOutputMismatchError: ${result.output}`);
        }
        if (opts.throwOnError)
          throw toSandboxError(
            new WorkflowAgentFailure(
              result.output,
              failureCategory,
              attemptId,
              failureCategory === "quota_or_routing",
            ),
          );
        return null;
      }
      let agentResult: unknown;
      if (opts.schema === undefined) {
        agentResult = result.output;
      } else if (result.structured !== undefined) {
        agentResult = cloneWorkflowBoundaryValue(result.structured);
      } else {
        if (options.signal.aborted) throw toSandboxError("Workflow was aborted.");
        failureCategory = "schema";
        throw toSandboxError(
          `StructuredOutputMissingError: Schema was required but agent returned no structured output. Output: ${result.output}`,
        );
      }
      const donePreview =
        opts.schema === undefined
          ? trimWorkflowPreview(result.output)
          : trimWorkflowPreview(result.structured);
      if (options.runLog) {
        const outputRecord: WorkflowOutputRecord = {
          type: "result",
          key: cacheKey,
          agentId,
          result: agentResult,
        };
        await options.runLog.persistRecord({
          type: options.signal.aborted ? "late_completion" : "succeeded",
          taskId: cacheKey,
          attemptId,
          agentId,
          value: agentResult,
          inputFingerprint,
          position: structuralPath,
          route: {
            provider: agentCtx.provider,
            model: agentCtx.model,
            ...(agentCtx.effort ? { effort: agentCtx.effort } : {}),
          },
          data: {
            label,
            phaseTitle,
            prompt,
            transcript: transcripts.get(agentId),
            tokens: agentOutputTokens,
          },
        });
        if (!options.runLog.outputsByCacheKey.has(cacheKey))
          options.runLog.outputsByCacheKey.set(cacheKey, outputRecord);
      }
      committedSuccess = true;
      emit("done", {
        ...attemptExtra,
        ...(donePreview !== undefined ? { resultPreview: donePreview } : {}),
      });
      if (options.signal.aborted) {
        emittedError = true;
        throw toSandboxError("Workflow was aborted after preserving a complete result.");
      }
      return agentResult;
    } catch (error) {
      const message = errorMessage(error);
      if (options.signal.aborted && !committedSuccess) {
        await options.runLog?.persistRecord({
          type: "partial_output",
          taskId: cacheKey,
          attemptId,
          agentId,
          value: transcripts.get(agentId)?.finalText ?? "",
        });
        failureCategory = "cancelled";
      }
      await recordTerminalFailure(message);
      const catchPreview = trimWorkflowPreview(message);
      if (!emittedError) {
        if (options.signal.aborted) {
          emit("error", {
            stopped: true,
            ...(catchPreview !== undefined ? { resultPreview: catchPreview } : {}),
          });
        } else {
          emit("error", catchPreview !== undefined ? { resultPreview: catchPreview } : undefined);
        }
        emittedError = true;
      }
      const safe = toSandboxError(error);
      safe.category = failureCategory;
      safe.attemptId = attemptId;
      safe.retryable = failureCategory === "quota_or_routing" || failureCategory === "cancelled";
      throw safe;
    } finally {
      // Single teardown after the journal result is durable.
      try {
        await usageWrites;
      } finally {
        releaseBudget?.();
        gate.release(agentCtx.provider);
        if (managedWorktree) {
          await retireWorktree({ worktree: managedWorktree, lease: worktreeLease });
        }
      }
    }
  };

  return { runAgent, agentCount: () => agentSeq };
}
