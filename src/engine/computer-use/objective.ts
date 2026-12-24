import { z } from "zod";
import { containsProtectedValue, sensitiveWindowText } from "./policy.ts";

const line = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .regex(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u);
const text = (limit: number) => line(limit).refine((value) => !sensitiveWindowText(value));

// Constraints can name protected categories but cannot supply their values.
const constraint = line(240).refine((value) => !containsProtectedValue(value));
const taskId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
export const windowRequest = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("run"),
    goal: text(1000),
    constraints: z.array(constraint).max(12).default([]),
  }),
  z.strictObject({ action: z.literal(["stop", "status"]), taskId }),
  z.strictObject({
    action: z.literal("steer"),
    taskId,
    instruction: text(500),
    questionId: taskId.optional(),
  }),
]);
export type WindowRequest = z.output<typeof windowRequest>;
export type Objective = Extract<WindowRequest, { action: "run" }>;
