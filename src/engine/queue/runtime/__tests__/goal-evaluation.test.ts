import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DiagnosticStream, diagnosticPath, isStreamEnabled } from "@/devtools/diagnostics.ts";
import { streamErrorToHttpError } from "@/engine/providers/_shared/retry.ts";
import { registerAllProviders } from "@/engine/providers/bootstrap.ts";
import * as providers from "@/engine/providers/registry.ts";
import {
  evaluateGoal,
  type GoalEvalDeps,
  type GoalEvaluationResult,
  runPromptClassifier,
} from "@/engine/queue/runtime/goal-evaluation.ts";
import { _resetGoalsForTesting, getActiveGoal, setActiveGoal } from "@/engine/queue/state.ts";
import { Session } from "@/engine/session/record/index.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { ProviderHttpError, QuotaExhaustedError } from "@/kernel/std/types/error-meta.ts";
import type { AgentEvent } from "@/kernel/std/types/events.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const SESSION_ID = "goal-eval-regression";
const savedConfigDir = process.env.OTHERSIDE_CONFIG_DIR;
const savedDebugLogDir = process.env.OTHERSIDE_DEBUG_LOG_DIR;
let tempRoot = "";

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function makeDeps(
  provider: ProviderId = "xai",
  model = provider === "xai" ? "grok-4.7" : "claude-opus-5-5",
  overrides: Partial<GoalEvalDeps> = {},
): GoalEvalDeps {
  const session = new Session(SESSION_ID, join(tempRoot, "workspace"));
  session.messages.push({
    role: "user",
    content: [{ type: "text", text: "Check the fixture." }],
  });
  const ctx: RequestContext = {
    provider,
    model,
    sessionId: SESSION_ID,
    cwd: join(tempRoot, "workspace"),
    agentic: true,
    effort: "high",
    permissionMode: "default",
    fastMode: false,
  };
  return {
    session,
    config: {} as never,
    ctx,
    cancelled: () => false,
    ...overrides,
  };
}

async function drainEvaluateGoal(
  deps: GoalEvalDeps,
): Promise<{ events: AgentEvent[]; result: GoalEvaluationResult | undefined }> {
  const events: AgentEvent[] = [];
  const generator = evaluateGoal(deps);
  let step = await generator.next();
  while (!step.done) {
    events.push(step.value);
    step = await generator.next();
  }
  return { events, result: step.value };
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "otherside-goal-eval-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(tempRoot, "config");
  delete process.env.OTHERSIDE_DEBUG_LOG_DIR;
  registerAllProviders();
  _resetGoalsForTesting();
});

afterEach(() => {
  registerAllProviders();
  _resetGoalsForTesting();
  restoreEnv("OTHERSIDE_CONFIG_DIR", savedConfigDir);
  restoreEnv("OTHERSIDE_DEBUG_LOG_DIR", savedDebugLogDir);
  removeScratch(tempRoot);
});

const GOAL_CHECK_DIAG = "OTHERSIDE_GOAL_CHECK_DIAG";
const savedGoalCheckDiag = process.env[GOAL_CHECK_DIAG];
beforeEach(() => {
  process.env[GOAL_CHECK_DIAG] = "1";
});
afterEach(() => restoreEnv(GOAL_CHECK_DIAG, savedGoalCheckDiag));

describe("runPromptClassifier context overflow fallback", () => {
  for (const provider of ["xai", "anthropic"] as const) {
    test(`${provider}: retries once with halved budget on context overflow and bounds the second request`, async () => {
      const d = makeDeps(provider);
      d.session.messages.splice(
        0,
        d.session.messages.length,
        ...Array.from({ length: 10 }, (_, index) => ({
          role: (index % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
          ...(index % 2 === 1 ? { id: `reply-${index}` } : {}),
          content: [{ type: "text" as const, text: "x".repeat(40_000) }],
        })),
      );
      const requestSizes: number[] = [];
      let attempts = 0;

      providers.register({
        ...providers.get(provider),
        startStreamAttempt(_ctx, body) {
          attempts += 1;
          requestSizes.push(JSON.stringify(body).length);
          if (attempts === 1) {
            throw new ProviderHttpError({
              provider,
              status: 400,
              body: JSON.stringify({
                error: {
                  code: "context_length_exceeded",
                  message: "maximum context length exceeded",
                },
              }),
            });
          }
          return {
            events: (async function* () {
              yield { kind: "text_delta", text: '{"ok":false,"reason":"still working"}' };
              yield { kind: "message_stop", stop_reason: "stop" };
            })(),
            abort() {},
          };
        },
      });

      const verdict = await runPromptClassifier(d, "fixture completed");
      expect(verdict).toEqual({ ok: false, reason: "still working" });
      expect(attempts).toBe(2);
      expect(requestSizes).toHaveLength(2);
      expect(requestSizes[1]!).toBeLessThan(requestSizes[0]!);
    });
  }

  test("stops after a single budget reduction when the halved request also overflows", async () => {
    let attempts = 0;
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        attempts += 1;
        throw new ProviderHttpError({
          provider: "xai",
          status: 400,
          body: JSON.stringify({
            error: {
              code: "context_length_exceeded",
              message: "maximum context length exceeded",
            },
          }),
        });
      },
    });

    await expect(runPromptClassifier(makeDeps("xai"), "fixture completed")).rejects.toThrow();
    expect(attempts).toBe(2);
  });

  test("does not retry auth, quota, refusal, invalid JSON, or cancellation as context overflow", async () => {
    // 1. Auth error
    let authAttempts = 0;
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        authAttempts += 1;
        throw new ProviderHttpError({
          provider: "xai",
          status: 401,
          body: JSON.stringify({ error: { code: "invalid_api_key", message: "unauthorized" } }),
        });
      },
    });
    await expect(runPromptClassifier(makeDeps("xai"), "fixture")).rejects.toThrow();
    expect(authAttempts).toBe(1);

    // 2. Quota exhausted
    let quotaAttempts = 0;
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        quotaAttempts += 1;
        throw new ProviderHttpError({
          provider: "xai",
          status: 429,
          quotaExhausted: true,
          body: JSON.stringify({ error: { code: "insufficient_quota", message: "quota spent" } }),
        });
      },
    });
    await expect(runPromptClassifier(makeDeps("xai"), "fixture")).rejects.toBeInstanceOf(
      QuotaExhaustedError,
    );
    expect(quotaAttempts).toBe(1);

    // 3. Refusal / invalid JSON
    let refusalAttempts = 0;
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        refusalAttempts += 1;
        return {
          events: (async function* () {
            yield { kind: "text_delta", text: "I cannot evaluate this." };
            yield { kind: "message_stop", stop_reason: "refusal" };
          })(),
          abort() {},
        };
      },
    });
    await expect(runPromptClassifier(makeDeps("xai"), "fixture")).rejects.toThrow();
    expect(refusalAttempts).toBe(1);

    // 4. Cancelled
    let cancelAttempts = 0;
    const cancelController = new AbortController();
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        cancelAttempts += 1;
        cancelController.abort("user-cancelled");
        throw new Error("aborted");
      },
    });
    await expect(
      runPromptClassifier(
        makeDeps("xai", "grok-4.7", {
          abortSignal: cancelController.signal,
          cancelled: () => cancelController.signal.aborted,
        }),
        "fixture",
      ),
    ).rejects.toThrow();
    expect(cancelAttempts).toBe(1);
  });
});

describe("evaluator model selection", () => {
  test("evaluateGoal uses grok-4.7 on xAI regardless of the main xAI model without mutating ctx", async () => {
    for (const mainModel of ["grok-4.7", "grok-4.6"]) {
      const seenContexts: RequestContext[] = [];
      providers.register({
        ...providers.get("xai"),
        startStreamAttempt(ctx) {
          seenContexts.push({ ...ctx });
          return {
            events: (async function* () {
              yield { kind: "text_delta", text: '{"ok":true,"reason":"done"}' };
              yield { kind: "message_stop", stop_reason: "stop" };
            })(),
            abort() {},
          };
        },
      });
      setActiveGoal(SESSION_ID, "all green");
      const d = makeDeps("xai", mainModel);
      const { result } = await drainEvaluateGoal(d);

      expect(result?.outcome).toBe("met");
      expect(d.ctx.model).toBe(mainModel);
      expect(seenContexts).toHaveLength(1);
      expect(seenContexts[0]?.model).toBe("grok-4.7");
      expect(seenContexts[0]?.agentic).toBe(false);
      expect(seenContexts[0]?.effort).toBe("low");
      expect(seenContexts[0]?.disableThinking).toBe(true);
    }
  });

  test("runPromptClassifier defaults to Composer on xAI while other providers keep their auxiliary model", async () => {
    let xaiModel = "";
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt(ctx) {
        xaiModel = ctx.model;
        return {
          events: (async function* () {
            yield { kind: "text_delta", text: '{"ok":true,"reason":"ok"}' };
            yield { kind: "message_stop", stop_reason: "stop" };
          })(),
          abort() {},
        };
      },
    });
    await runPromptClassifier(makeDeps("xai", "grok-4.7"), "condition");
    expect(xaiModel).toBe("grok-composer-2.5-fast");

    let anthropicModel = "";
    providers.register({
      ...providers.get("anthropic"),
      startStreamAttempt(ctx) {
        anthropicModel = ctx.model;
        return {
          events: (async function* () {
            yield { kind: "text_delta", text: '{"ok":true,"reason":"ok"}' };
            yield { kind: "message_stop", stop_reason: "stop" };
          })(),
          abort() {},
        };
      },
    });
    setActiveGoal(SESSION_ID, "condition");
    await drainEvaluateGoal(makeDeps("anthropic", "claude-opus-5-5"));
    expect(anthropicModel).toBe("claude-haiku-5-5");
  });
});

describe("late evaluator responses", () => {
  test.each([
    "cancelled",
    "timed_out",
  ] as const)("ignores a verdict after the check was %s", async (outcome) => {
    const controller = new AbortController();
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt(ctx) {
        return {
          events: (async function* () {
            if (outcome === "cancelled") controller.abort("user-cancelled");
            else
              await new Promise<void>((resolve) =>
                ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true }),
              );
            yield { kind: "text_delta", text: '{"ok":true,"reason":"late response"}' };
            yield { kind: "message_stop", stop_reason: "stop" };
          })(),
          abort() {},
        };
      },
    });
    setActiveGoal(SESSION_ID, "fixture completed");
    const { events, result } = await drainEvaluateGoal(
      makeDeps("xai", "grok-4.7", {
        abortSignal: controller.signal,
        cancelled: () => controller.signal.aborted,
        timeoutMs: 15,
      }),
    );
    expect(events.some((event) => event.kind === "goal_verdict")).toBe(false);
    expect(getActiveGoal(SESSION_ID)?.condition).toBe("fixture completed");
    if (outcome === "cancelled") expect(result).toBeUndefined();
    else expect(result?.outcome).toBe("timed_out");
  });
});

describe("goal-check diagnostics and sanitized failure reasons", () => {
  test("records sanitized diagnostics without confidential sentinels once the stream is on", async () => {
    expect(isStreamEnabled("goal-check" as DiagnosticStream)).toBe(true);

    const conditionSentinel = "SECRET_GOAL_CONDITION_777";
    const userSentinel = "SECRET_USER_TEXT_666";
    const responseSentinel = "SECRET_RESPONSE_TEXT_555";
    const bodySentinel = "SECRET_ERROR_BODY_444";
    const headerSentinel = "Bearer SECRET_TOKEN_333";
    const accountSentinel = "SECRET_ACCOUNT_222";
    const signatureSentinel = "SECRET_SIGNATURE_111";

    // The session already runs the evaluator's model, so a refused check has no other model to ask.
    const d = makeDeps("xai", "grok-4.7");
    d.session.messages.splice(
      0,
      d.session.messages.length,
      {
        role: "user",
        content: [{ type: "text", text: userSentinel }],
      },
      {
        role: "assistant",
        producedAccount: accountSentinel,
        content: [
          { type: "thinking", text: "thought", signature: signatureSentinel },
          { type: "text", text: responseSentinel },
        ],
      },
    );

    // 1. API failure (both via ErrorMeta and via Error.cause)
    let callCount = 0;
    providers.register({
      ...providers.get("xai"),
      recoverableError(err, ctx, attempt) {
        if (err instanceof Error && err.cause instanceof ProviderHttpError) {
          throw err;
        }
        return providers.get("anthropic").recoverableError(err, ctx, attempt);
      },
      startStreamAttempt() {
        callCount += 1;
        const httpErr = new ProviderHttpError({
          provider: "xai",
          status: 400,
          headers: { authorization: headerSentinel },
          body: JSON.stringify({
            error: { code: "invalid_request", message: bodySentinel },
          }),
        });
        if (callCount === 1) throw httpErr;
        throw new Error(`wrapped ${bodySentinel}`, { cause: httpErr });
      },
    });
    setActiveGoal(SESSION_ID, conditionSentinel);
    const failedRun = await drainEvaluateGoal(d);
    expect(failedRun.result?.outcome).toBe("failed");
    expect(failedRun.result?.reason).toBeDefined();
    expect(failedRun.result?.reason).toContain("api_error");

    const causeFailedRun = await drainEvaluateGoal(d);
    expect(causeFailedRun.result?.outcome).toBe("failed");
    expect(causeFailedRun.result?.reason).toContain("api_error");
    expect(causeFailedRun.result?.reason).toContain("http_400");

    // 2. Invalid verdict JSON
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        return {
          events: (async function* () {
            yield { kind: "text_delta", text: `not json ${responseSentinel}` };
            yield { kind: "message_stop", stop_reason: "stop" };
          })(),
          abort() {},
        };
      },
    });
    const invalidVerdictRun = await drainEvaluateGoal(d);
    expect(invalidVerdictRun.result?.outcome).toBe("failed");
    expect(invalidVerdictRun.result?.reason).toBe("invalid_verdict");

    // 3. Timeout
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt(ctx) {
        return {
          events: (async function* () {
            await new Promise<void>((resolve) => {
              ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw new Error("aborted");
          })(),
          abort() {},
        };
      },
    });
    const timeoutRun = await drainEvaluateGoal({ ...d, timeoutMs: 15 });
    expect(timeoutRun.result?.outcome).toBe("timed_out");

    // 4. Cancelled
    const cancelCtrl = new AbortController();
    cancelCtrl.abort("cancelled");
    const cancelledRun = await drainEvaluateGoal({
      ...d,
      abortSignal: cancelCtrl.signal,
      cancelled: () => true,
    });
    expect(cancelledRun.result).toBeUndefined();

    const logFile = diagnosticPath({
      stream: "goal-check" as DiagnosticStream,
      sessionId: SESSION_ID,
    });
    expect(existsSync(logFile)).toBe(true);
    const rawLog = readFileSync(logFile, "utf8");
    const lines = rawLog
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines.length).toBeGreaterThanOrEqual(5);
    expect(lines[0]).toMatchObject({
      provider: "xai",
      model: "grok-4.7",
      outcome: "failed",
      errorCategory: "api_error",
      status: 400,
    });
    expect(lines[1]).toMatchObject({
      provider: "xai",
      model: "grok-4.7",
      outcome: "failed",
      errorCategory: "api_error",
      errorClass: "invalid_request",
      status: 400,
    });
    expect(lines[2]).toMatchObject({
      provider: "xai",
      model: "grok-4.7",
      outcome: "failed",
      errorCategory: "invalid_verdict",
    });
    expect(lines[3]).toMatchObject({
      provider: "xai",
      model: "grok-4.7",
      outcome: "timed_out",
      errorCategory: "timeout",
    });
    expect(lines[4]).toMatchObject({
      provider: "xai",
      model: "grok-4.7",
      outcome: "cancelled",
      errorCategory: "cancelled",
    });

    for (const sentinel of [
      conditionSentinel,
      userSentinel,
      responseSentinel,
      bodySentinel,
      headerSentinel,
      "SECRET_TOKEN_333",
      accountSentinel,
      signatureSentinel,
    ]) {
      expect(rawLog).not.toContain(sentinel);
      expect(failedRun.result?.reason ?? "").not.toContain(sentinel);
      expect(causeFailedRun.result?.reason ?? "").not.toContain(sentinel);
      expect(invalidVerdictRun.result?.reason ?? "").not.toContain(sentinel);
    }
  });
});

function answeringProvider(reply: string): void {
  providers.register({
    ...providers.get("xai"),
    startStreamAttempt() {
      return {
        events: (async function* () {
          yield { kind: "text_delta", text: reply };
          yield { kind: "message_stop", stop_reason: "stop" };
        })(),
        abort() {},
      };
    },
  });
}

function silentProvider(): void {
  providers.register({
    ...providers.get("xai"),
    startStreamAttempt(ctx) {
      return {
        events: (async function* () {
          await new Promise<void>((resolve) => {
            ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new Error("aborted");
        })(),
        abort() {},
      };
    },
  });
}

describe("the goal check deadline", () => {
  test("gives a check thirty seconds before it times out", async () => {
    jest.useFakeTimers();
    try {
      silentProvider();
      setActiveGoal(SESSION_ID, "fixture completed");
      let settled = false;
      const pending = drainEvaluateGoal(makeDeps()).finally(() => {
        settled = true;
      });
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      jest.advanceTimersByTime(29_999);
      for (let tick = 0; tick < 20; tick += 1) await Promise.resolve();
      expect(settled).toBe(false);
      jest.advanceTimersByTime(1);
      const { result } = await pending;
      expect(result?.outcome).toBe("timed_out");
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("goal iterations", () => {
  test("an unmet verdict counts one and keeps its reason", async () => {
    answeringProvider('{"ok":false,"reason":"two tests still fail"}');
    setActiveGoal(SESSION_ID, "all green");
    const { events, result } = await drainEvaluateGoal(makeDeps());
    expect(result).toEqual({ outcome: "not_met", reason: "two tests still fail", iteration: 1 });
    expect(events[0]).toEqual({ kind: "goal_eval_start", condition: "all green", iteration: 1 });
    expect(getActiveGoal(SESSION_ID)).toMatchObject({
      iterations: 1,
      lastReason: "two tests still fail",
    });
  });

  test("a met verdict is counted as the next iteration", async () => {
    answeringProvider('{"ok":true,"reason":"green"}');
    setActiveGoal(SESSION_ID, "all green");
    const { result } = await drainEvaluateGoal(makeDeps());
    expect(result).toEqual({ outcome: "met", iteration: 1 });
  });

  test("a check that failed is not counted", async () => {
    answeringProvider("not a verdict");
    setActiveGoal(SESSION_ID, "all green");
    await drainEvaluateGoal(makeDeps());
    expect(getActiveGoal(SESSION_ID)?.iterations).toBe(0);
  });

  test("a check that timed out is not counted", async () => {
    silentProvider();
    setActiveGoal(SESSION_ID, "all green");
    await drainEvaluateGoal(makeDeps("xai", "grok-4.7", { timeoutMs: 15 }));
    expect(getActiveGoal(SESSION_ID)?.iterations).toBe(0);
  });

  test("a check that was cancelled is not counted", async () => {
    silentProvider();
    setActiveGoal(SESSION_ID, "all green");
    const controller = new AbortController();
    const pending = drainEvaluateGoal(
      makeDeps("xai", "grok-4.7", {
        abortSignal: controller.signal,
        cancelled: () => controller.signal.aborted,
      }),
    );
    setTimeout(() => controller.abort("user-cancelled"), 5);
    await pending;
    expect(getActiveGoal(SESSION_ID)?.iterations).toBe(0);
  });
});

describe("a verdict without a reason", () => {
  test("is an unmet verdict, not a failed check", async () => {
    answeringProvider('{"ok":false}');
    setActiveGoal(SESSION_ID, "all green");
    const { events, result } = await drainEvaluateGoal(makeDeps());
    expect(result).toEqual({ outcome: "not_met", reason: undefined, iteration: 1 });
    expect(events.some((event) => event.kind === "turn_notice")).toBe(false);
    expect(getActiveGoal(SESSION_ID)?.lastReason).toBeUndefined();
  });

  test("meets the goal when it says ok", async () => {
    answeringProvider('{"ok":true}');
    setActiveGoal(SESSION_ID, "all green");
    const { result } = await drainEvaluateGoal(makeDeps());
    expect(result?.outcome).toBe("met");
  });
});

describe("a goal check that failed", () => {
  test("warns with its sanitized reason", async () => {
    providers.register({
      ...providers.get("xai"),
      startStreamAttempt() {
        throw new ProviderHttpError({
          provider: "xai",
          status: 400,
          headers: { authorization: "Bearer SECRET_TOKEN_999" },
          body: JSON.stringify({ error: { code: "invalid_request", message: "SECRET_BODY_888" } }),
        });
      },
    });
    setActiveGoal(SESSION_ID, "SECRET_CONDITION_777");
    const { events, result } = await drainEvaluateGoal(makeDeps());
    const warnings = events.filter((event) => event.kind === "turn_notice");
    expect(warnings).toEqual([
      { kind: "turn_notice", text: `Goal check failed · ${result?.reason}`, level: "warning" },
    ]);
    for (const secret of ["SECRET_TOKEN_999", "SECRET_BODY_888", "SECRET_CONDITION_777"]) {
      expect(JSON.stringify(warnings)).not.toContain(secret);
    }
  });

  test("does not warn when the check timed out, since the pause says so", async () => {
    silentProvider();
    setActiveGoal(SESSION_ID, "all green");
    const { events } = await drainEvaluateGoal(makeDeps("xai", "grok-4.7", { timeoutMs: 15 }));
    expect(events.some((event) => event.kind === "turn_notice")).toBe(false);
  });
});

function refusedBody(code: string): string {
  return JSON.stringify({
    error: {
      type: "invalid_request_error",
      code,
      param: "input[3].call_id",
      message: "SECRET_REFUSAL_TEXT",
    },
  });
}

/** Codex whose cheap model refuses every request while the session's own model answers. */
function codexRefusingCheapModel(sessionReply: () => string): RequestContext[] {
  const seen: RequestContext[] = [];
  providers.register({
    ...providers.get("codex"),
    startStreamAttempt(ctx) {
      seen.push({ ...ctx });
      if (ctx.model === "gpt-6-luna") {
        throw new ProviderHttpError({
          provider: "codex",
          status: 400,
          body: refusedBody("invalid_value"),
        });
      }
      return {
        events: (async function* () {
          yield { kind: "text_delta", text: sessionReply() };
          yield { kind: "message_stop", stop_reason: "stop" };
        })(),
        abort() {},
      };
    },
  });
  return seen;
}

function goalCheckLines(): Record<string, unknown>[] {
  const file = diagnosticPath({ stream: "goal-check" as DiagnosticStream, sessionId: SESSION_ID });
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("an evaluator the provider refused", () => {
  test("is asked again on the session's own model, at the session's effort", async () => {
    const seen = codexRefusingCheapModel(() => '{"ok":false,"reason":"one test fails"}');
    setActiveGoal(SESSION_ID, "all green");
    const { events, result } = await drainEvaluateGoal(makeDeps("codex", "gpt-6.2-sol"));

    expect(result).toEqual({ outcome: "not_met", reason: "one test fails", iteration: 1 });
    expect(events.some((event) => event.kind === "turn_notice")).toBe(false);
    expect(seen.map((ctx) => [ctx.model, ctx.effort])).toEqual([
      ["gpt-6-luna", "high"],
      ["gpt-6.2-sol", "high"],
    ]);
  });

  test("leaves both attempts in the diagnostic, the refusal named by its code", async () => {
    codexRefusingCheapModel(() => '{"ok":false,"reason":"one test fails"}');
    setActiveGoal(SESSION_ID, "all green");
    await drainEvaluateGoal(makeDeps("codex", "gpt-6.2-sol"));

    const lines = goalCheckLines();
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      model: "gpt-6-luna",
      outcome: "failed",
      status: 400,
      errorType: "invalid_request_error",
      errorCode: "invalid_value",
      errorParam: "input[3].call_id",
      retriedOnSessionModel: true,
    });
    expect(lines[1]).toMatchObject({ model: "gpt-6.2-sol", outcome: "not_met" });
    expect(JSON.stringify(lines)).not.toContain("SECRET_REFUSAL_TEXT");
  });

  test("names the provider's code in the warning when the session's model fails too", async () => {
    providers.register({
      ...providers.get("codex"),
      startStreamAttempt() {
        throw new ProviderHttpError({
          provider: "codex",
          status: 400,
          body: refusedBody("bad_item"),
        });
      },
    });
    setActiveGoal(SESSION_ID, "all green");
    const { events, result } = await drainEvaluateGoal(makeDeps("codex", "gpt-6.2-sol"));

    expect(result?.outcome).toBe("failed");
    const warnings = events.flatMap((event) => (event.kind === "turn_notice" ? [event.text] : []));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("http_400");
    expect(warnings[0]).toContain("bad_item");
    expect(warnings[0]).not.toContain("SECRET_REFUSAL_TEXT");
  });

  test("is not asked again after a quota stop", async () => {
    const calls: string[] = [];
    providers.register({
      ...providers.get("codex"),
      startStreamAttempt(ctx) {
        calls.push(ctx.model);
        throw new QuotaExhaustedError({
          provider: "codex",
          model: ctx.model,
          resetEpochMs: null,
          message: "limit",
        });
      },
    });
    setActiveGoal(SESSION_ID, "all green");
    await drainEvaluateGoal(makeDeps("codex", "gpt-6.2-sol"));
    expect(calls).toEqual(["gpt-6-luna"]);
  });

  test("is not asked again after the check timed out", async () => {
    const calls: string[] = [];
    providers.register({
      ...providers.get("codex"),
      startStreamAttempt(ctx) {
        calls.push(ctx.model);
        return {
          events: (async function* () {
            await new Promise<void>((resolve) => {
              ctx.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw new Error("aborted");
          })(),
          abort() {},
        };
      },
    });
    setActiveGoal(SESSION_ID, "all green");
    const { result } = await drainEvaluateGoal(makeDeps("codex", "gpt-6.2-sol", { timeoutMs: 15 }));
    expect(result?.outcome).toBe("timed_out");
    expect(calls).toEqual(["gpt-6-luna"]);
  });
});

describe("an evaluator stopped at its output limit", () => {
  test("fails the check instead of reading its cut answer as a verdict", async () => {
    providers.register({
      ...providers.get("codex"),
      startStreamAttempt() {
        return {
          events: (async function* () {
            yield { kind: "text_delta" as const, text: '{"ok":true' };
            throw streamErrorToHttpError({
              provider: "codex/responses",
              rawBody: JSON.stringify({
                error: { type: "api_error", message: "incomplete response: max_output_tokens" },
              }),
              fallbackStatus: 500,
            });
          })(),
          abort() {},
        };
      },
    });
    setActiveGoal(SESSION_ID, "all green");
    const { result } = await drainEvaluateGoal(makeDeps("codex", "gpt-6.2-sol"));

    expect(result?.outcome).toBe("failed");
    expect(getActiveGoal(SESSION_ID)?.iterations).toBe(0);
  });
});

describe("the evaluator's transcript budget", () => {
  test("is half the evaluator's window, at most 100K tokens", async () => {
    answeringProvider('{"ok":false,"reason":"work remains"}');
    setActiveGoal(SESSION_ID, "all green");
    await drainEvaluateGoal(makeDeps("xai", "grok-4.7"));
    expect(goalCheckLines()[0]).toMatchObject({ model: "grok-4.7", initialBudgetTokens: 100_000 });
  });
});
