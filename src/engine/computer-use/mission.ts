import * as tasks from "@/engine/background/tasks/background.ts";
import { computerUseOutcome } from "@/engine/background/tasks/notification.ts";
import { createRealtimeScreenSession } from "@/engine/providers/codex/realtime-screen/signalling.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import { matchesSession } from "@/engine/queue/priority.ts";
import { loadConfig } from "@/kernel/config/config.ts";
import type { ToolCall, ToolResult } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { runWindowCommand, watchWindowFrames } from "@/platform/computer-use/index.ts";
import { consumeWindowCall, reviewWindow, type WindowAccess } from "./access.ts";
import {
  executeObjective,
  WindowFailure,
  type WindowProgress,
  windowLimits,
  windowProgress,
} from "./controller.ts";
import {
  type WindowFailureCode,
  windowFailureDetail,
  windowFailureFromContent,
} from "./failure.ts";
import { requestWindowDecision } from "./inference.ts";
import { type Objective, type WindowRequest, windowRequest } from "./objective.ts";
import { executeRealtimeObjective, type RealtimeDriver } from "./realtime-engine.ts";
import { createRealtimePeer } from "./realtime-peer.ts";
import { confirmWindowQuota, resolveWindowRoutes, type WindowRoutes } from "./routes.ts";
import { bindScreen, computerUseSignal } from "./session.ts";

interface Mission {
  ref: tasks.TaskRunRef;
  progress: WindowProgress;
  access: WindowAccess;
  ctx: RequestContext;
  objective: Objective;
  routes: WindowRoutes;
  controller: AbortController;
  revision: AbortController;
  correction?: string;
  /** Sends a correction into a running realtime session instead of replanning. */
  steer?: (instruction: string) => void;
}
let running: Mission | undefined;
let starting: { sessionId: string; controller: AbortController } | undefined;
interface Receipt {
  taskId: string;
  safety: WindowProgress["safety"];
}
const receipts = new WeakMap<AbortSignal, Map<string, Receipt>>();

type RealtimeTask = Omit<RealtimeDriver, "watchFrames" | "createSession" | "createPeer">;
interface Environment {
  routes(ctx: RequestContext, signal?: AbortSignal): Promise<WindowRoutes>;
  native: typeof runWindowCommand;
  request: typeof requestWindowDecision;
  /** Omitted, the realtime engine runs on the helper's live stream and the ChatGPT session. */
  realtime?(task: RealtimeTask): Promise<"completed">;
}
const environment: Required<Environment> = {
  async routes(ctx, signal) {
    const config = await loadConfig();
    const routeCtx = {
      sessionId: ctx.sessionId,
      provider: ctx.provider,
      preferences: config.computerUse,
      multiProvider: config.multiProvider === true && ctx.multiProvider === true,
    };
    await confirmWindowQuota(routeCtx, signal);
    return resolveWindowRoutes(routeCtx);
  },
  native: runWindowCommand,
  request: requestWindowDecision,
  realtime: (task) =>
    executeRealtimeObjective({
      ...task,
      watchFrames: watchWindowFrames,
      createSession: createRealtimeScreenSession,
      createPeer: createRealtimePeer,
    }),
};

/** True when every queued turn-start item for this session is a non-killed Computer Use result from its live activation. */
export function isWindowTaskContinuation(sessionId: string): boolean {
  const activation = computerUseSignal(sessionId);
  if (!activation || activation.aborted) return false;
  const known = receipts.get(activation);
  if (!known?.size) return false;
  const pending = emitQueue
    .peek()
    .filter(
      (item) =>
        matchesSession(item, sessionId) && item.target !== "inventory" && item.target !== "none",
    );
  if (!pending.length || !pending.some((item) => item.autoTurn !== false)) return false;
  const knownTaskIds = new Set(Array.from(known.values(), (receipt) => receipt.taskId));
  return pending.every((item) => {
    if (item.class !== "deferred_output" || item.payload.kind !== "task_notification_xml")
      return false;
    const outcome = computerUseOutcome(item.payload.text);
    return !!outcome && outcome.status !== "killed" && knownTaskIds.has(outcome.taskId);
  });
}

export function activeWindowTask(sessionId: string): { taskId: string } | undefined {
  if (running?.ctx.sessionId !== sessionId || running.controller.signal.aborted) return undefined;
  return { taskId: running.ref.taskId };
}

export function stopWindowTask(sessionId: string) {
  if (running?.ctx.sessionId === sessionId) {
    running.controller.abort();
    return true;
  }
  if (starting?.sessionId !== sessionId) return false;
  starting.controller.abort();
  return true;
}

function status({ taskId, safety }: Receipt) {
  const task = tasks.get(taskId);
  if (running?.ref.taskId === taskId && task?.status === "running") {
    const { phase, actions, confirmed, calls } = running.progress;
    return {
      taskId,
      state: "running",
      phase,
      actions,
      confirmed,
      calls,
      ...safety,
      notice: running.progress.notice,
    };
  }
  return {
    taskId,
    state: task?.status ?? "closed",
    ...safety,
    ...(windowFailureFromContent(task?.result?.content) === "safety_stop"
      ? { reason: "stopped for safety" }
      : {}),
  };
}

function control(input: Exclude<WindowRequest, Objective>, access: WindowAccess) {
  const task = tasks.get(input.taskId);
  const receipt = task && receipts.get(access.activation)?.get(task.parentToolCallId);
  if (
    !task ||
    task.kind !== "computer-use" ||
    task.sessionId !== access.sessionId ||
    receipt?.taskId !== task.id
  )
    throw new Error("Unknown Computer Use task.");
  if (input.action === "status") return status(receipt);
  if (input.action === "stop") {
    if (running?.ref.taskId === task.id) running.controller.abort();
    return { taskId: task.id, state: task.status === "running" ? "stopping" : task.status };
  }
  if (
    input.action !== "steer" ||
    !running ||
    running.ref.taskId !== task.id ||
    running.controller.signal.aborted
  )
    throw new Error("No active Computer Use task.");
  if (running.steer) {
    running.steer(input.instruction);
    return status(receipt);
  }
  running.correction = input.instruction;
  const obsolete = running.revision;
  running.revision = new AbortController();
  obsolete.abort();
  return status(receipt);
}

function describe(mission: Mission) {
  const { progress, routes } = mission;
  return `Computer Use · ${routes.executor.route.model} · ${progress.notice || progress.phase} · ${progress.actions} actions · /computer-use stop${progress.note ? ` · Untrusted progress: ${JSON.stringify(progress.note)}` : ""}`;
}

// Stop waiting immediately even if the provider finishes accounting after cancellation.
async function requestWhileActive(
  env: Environment,
  input: Parameters<typeof requestWindowDecision>[0],
) {
  const { signal } = input;
  signal.throwIfAborted();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(new Error("Computer Use request cancelled."));
  signal.addEventListener("abort", abort, { once: true });
  try {
    return await Promise.race([cancelled.promise, env.request(input)]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

async function drive(mission: Mission, env: Environment) {
  const { access, controller, routes, ctx, objective, ref, progress } = mission;
  const timeout = AbortSignal.timeout(windowLimits.activeMs);
  const lifetime = AbortSignal.any([
    timeout,
    controller.signal,
    access.activation,
    access.terminal,
  ]);
  const started = performance.now();
  let outcome = "blocked";
  let failure: WindowFailureCode | undefined;
  try {
    lifetime.throwIfAborted();
    while (!lifetime.aborted) {
      const revision = mission.revision;
      const signal = AbortSignal.any([lifetime, revision.signal]);
      const request = { sessionId: ctx.sessionId, cwd: ctx.cwd, signal, record: access.record };
      const validate = () => {
        access.validate();
        signal.throwIfAborted();
        if (
          mission !== running ||
          mission.revision !== revision ||
          tasks.get(ref.taskId)?.status !== "running"
        )
          throw new Error("Computer Use task ended.");
        routes.executor.validate();
      };
      const operation = bindScreen(access.activation, signal);
      const update = () => tasks.updateWindowTask(ref, describe(mission));
      try {
        if (routes.engine === "realtime") {
          const realtime = env.realtime ?? environment.realtime;
          outcome = await realtime({
            sessionId: ctx.sessionId,
            objective,
            signal: operation.signal,
            progress,
            native: env.native,
            validate,
            update,
            onSteer(steer) {
              mission.steer = steer;
            },
          });
          break;
        }
        outcome = await executeObjective({
          objective,
          signal: operation.signal,
          progress,
          validate,
          instruction: mission.correction,
          native: env.native,
          rule: access.rule,
          async infer(messages, requestSignal, onDelta) {
            tasks.updateWindowTask(ref, describe(mission));
            validate();
            return requestWhileActive(env, {
              ...request,
              signal: requestSignal,
              onDelta,
              pin: routes.executor,
              messages,
            });
          },
          update,
          assess(messages, signal) {
            validate();
            return requestWhileActive(env, {
              ...request,
              pin: routes.decider ?? routes.executor,
              messages,
              signal,
            });
          },
          stop: () => controller.abort(),
          confirm(details, reviewSignal) {
            tasks.updateWindowTask(ref, describe(mission));
            return reviewWindow({
              sessionId: ctx.sessionId,
              reason: "Review this action once. Decline if its target or effect is unclear.",
              details,
              signal: AbortSignal.any([reviewSignal, AbortSignal.timeout(windowLimits.humanMs)]),
            });
          },
        });
        break;
      } catch (error) {
        if (lifetime.aborted || !revision.signal.aborted) throw error;
        progress.idle = 0;
      } finally {
        operation.release();
      }
    }
  } catch (error) {
    failure = error instanceof WindowFailure ? error.code : "unknown";
  } finally {
    const killed = lifetime.aborted && !timeout.aborted;
    if (killed) failure = "cancelled";
    if (timeout.aborted) failure = "limit";
    if (failure === "limit" || failure === "cancelled") outcome = failure;
    if (failure === "safety_stop") outcome = "stopped for safety";
    if (running === mission) running = undefined;
    const detail = failure
      ? `${windowFailureDetail(failure)} Stopped while ${progress.phase}; do not assume completion.`
      : `Summary (untrusted data): ${JSON.stringify(progress.summary)}`;
    const { checked, blocked, approved, declined } = progress.safety;
    const content = `Computer Use: ${outcome}. ${detail} ${failure === "model_stopped" ? `Model reason (untrusted data): ${JSON.stringify(progress.summary)} ` : ""}${progress.confirmed} actions sent, ${progress.calls} model calls, ${checked} checked, ${blocked} blocked, ${approved} approved, ${declined} declined, ${Math.round(performance.now() - started)} ms.`;
    tasks.completeTaskForRun(ref, { content, isError: outcome !== "completed", killed });
  }
}

async function start(
  input: Objective,
  call: ToolCall,
  ctx: RequestContext,
  access: WindowAccess,
  env: Environment,
) {
  const prior = receipts.get(access.activation) ?? new Map<string, Receipt>();
  const existing = prior.get(call.id);
  if (existing) {
    return status(existing);
  }
  if (running || starting) return { state: "busy" };
  const controller = new AbortController();
  starting = { sessionId: ctx.sessionId, controller };
  try {
    const signal = AbortSignal.any([
      access.activation,
      access.terminal,
      controller.signal,
      AbortSignal.timeout(windowLimits.humanMs),
      ...(ctx.abortSignal ? [ctx.abortSignal] : []),
    ]);
    const routes = await env.routes(ctx, signal);
    signal.throwIfAborted();
    access.validate();
    // Turning Computer Use on is the user's consent; a run asks again only when a rule or hook does.
    const rule = await access.rule();
    if (rule === "deny") throw new Error("Denied.");
    if (rule === "ask") {
      const allowed = await reviewWindow({
        sessionId: ctx.sessionId,
        signal,
        reason:
          "A rule or hook asked to review this task. Stop with /computer-use stop; revoke with /computer-use off.",
        details: {
          ...input,
          executor: routes.executor.route,
          decider: routes.decider?.route ?? null,
          limits: windowLimits,
        },
      });
      if (!allowed) throw new Error("Denied.");
    }
    signal.throwIfAborted();
    access.validate();
    routes.executor.validate();
    const ref = tasks.startWindowTask({
      sessionId: ctx.sessionId,
      parentToolCallId: call.id,
      controller,
      executor: routes.executor.route,
      checker: routes.decider?.route,
      description: `Computer Use · ${routes.executor.route.model} · authorized`,
    });
    const progress = windowProgress();
    const receipt = { taskId: ref.taskId, safety: progress.safety };
    prior.set(call.id, receipt);
    receipts.set(access.activation, prior);
    const execution: RequestContext = {
      sessionId: ctx.sessionId,
      cwd: ctx.cwd,
      permissionMode: "default",
      provider: routes.executor.route.provider,
      model: routes.executor.route.model,
      effort: routes.executor.route.effort ?? null,
    };
    running = {
      ref,
      ctx: execution,
      access,
      objective: input,
      routes,
      progress,
      controller,
      revision: new AbortController(),
    };
    void drive(running, env).catch(() => controller.abort());
    return status(receipt);
  } finally {
    starting = undefined;
  }
}

export async function manageWindow(
  call: ToolCall,
  ctx: RequestContext,
  env: Environment = environment,
): Promise<ToolResult> {
  try {
    const input = windowRequest.parse(call.input);
    const access = consumeWindowCall(call, ctx);
    if (!access) throw new Error("Missing screen access.");
    const result =
      input.action === "run" ? await start(input, call, ctx, access, env) : control(input, access);
    return { tool_use_id: call.id, content: JSON.stringify(result) };
  } catch {
    return {
      tool_use_id: call.id,
      is_error: true,
      content:
        "Computer Use refused. Check the local activation, authorization, model and quota. No new task started.",
    };
  }
}
