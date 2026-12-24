import { afterEach, expect, test } from "bun:test";
import { sessionEndBudgetMs } from "@/kernel/hooks/timeout.ts";
import { restoreEnvVar } from "@/kernel/std/testing/isolate-env.ts";
import type { CommandHookEntry } from "@/kernel/std/types/hook-entry.ts";

const BUDGET_ENV = "OTHERSIDE_SESSION_END_HOOKS_TIMEOUT_MS";
const savedBudget = process.env[BUDGET_ENV];

afterEach(() => restoreEnvVar(BUDGET_ENV, savedBudget));

const hook = (timeout?: number): CommandHookEntry =>
  timeout === undefined
    ? { matcher: "", command: "true" }
    : { matcher: "", command: "true", timeout };

test("session-end hooks share a short budget that a declared timeout or the variable raises", () => {
  delete process.env[BUDGET_ENV];
  expect(sessionEndBudgetMs([])).toBe(1_500);
  expect(sessionEndBudgetMs([hook(), hook(1)])).toBe(1_500);
  expect(sessionEndBudgetMs([hook(), hook(10)])).toBe(10_000);
  expect(sessionEndBudgetMs([hook(600)])).toBe(60_000);
  process.env[BUDGET_ENV] = "4000";
  expect(sessionEndBudgetMs([hook(600)])).toBe(4_000);
});
