import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { windowRequest } from "@/engine/computer-use/objective.ts";
import { windowRole } from "@/engine/computer-use/routes.ts";
import type { PendingPermission } from "@/kernel/channels/permission.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { splitByColumnWidth } from "@/terminal-runtime/text/column-chunks.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const route = windowRole;
const limit = z.int().positive();
const objective = windowRequest.options[0].extend({
  executor: route,
  decider: route.nullable(),
  limits: z.strictObject({
    actions: limit,
    calls: limit,
    activeMs: limit,
    humanMs: limit,
    idle: limit,
  }),
});
const operation = z.strictObject({
  command: z.string().min(1),
  app: z.string().min(1),
  reason: z.string().min(1),
});

type Field = [label: string, value: string];
interface Review {
  question: string;
  fields: Field[];
  reason: string;
}

export function computerUseReview(pending: PendingPermission, width: number) {
  if (pending.source || pending.input != null) return;
  const review = readReview(pending);
  if (!review) return;
  const { reason } = review;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason)) return;
  const body = review.fields.flatMap((field) => fieldRows(field, width));
  if (body.some((row) => stringWidth(row) > width)) return;
  return { body, question: review.question, reason };
}

function readReview({ argsPreview: preview, reason }: PendingPermission): Review | undefined {
  let input: unknown;
  try {
    input = JSON.parse(preview);
    // The local producer serializes once. Never approve a duplicate key or a rounded number.
    if (JSON.stringify(input) !== preview) return;
  } catch {
    return;
  }
  if (!isRecord(input)) return;
  if ("command" in input) return operationReview(input, reason);
  if (input.action === "run") {
    const parsed = objective.safeParse(input);
    if (!parsed.success || !isDeepStrictEqual(parsed.data, input)) return;
    return objectiveReview(parsed.data, reason);
  }
  const parsed = windowRequest.safeParse(input);
  if (!parsed.success || !isDeepStrictEqual(parsed.data, input)) return;
  const control = parsed.data;
  if (control.action === "run") return;
  const fields: Field[] = [["Task", control.taskId]];
  let question = control.action === "stop" ? "Stop this task?" : "Check this task’s status?";
  if (control.action === "steer") {
    question = "Send this instruction to the running task?";
    if (control.questionId) fields.push(["Question ID", control.questionId]);
    fields.push(["Instruction", quote(control.instruction)]);
  }
  return {
    fields,
    question,
    reason: reason ?? "A rule or hook requires approval for this task control.",
  };
}

function objectiveReview(input: z.output<typeof objective>, reason?: string): Review | undefined {
  const { goal, constraints, executor, decider, limits } = input;
  const fields: Field[] = [
    ["Goal", quote(goal)],
    ["Restrictions", constraints.map(quote).join("; ") || "None specified"],
    ["Executor", modelLabel(executor)],
    ["Checker", decider ? modelLabel(decider) : "Executor"],
    [
      "Limits",
      `${duration(limits.activeMs)} total · ${limits.actions} actions · ${limits.calls} model calls`,
    ],
    ["Timeouts", `${duration(limits.humanMs)} per reply · ${limits.idle} steps without progress`],
  ];
  const disclosure = "Screenshots of the whole display and text hints go to the executor.";
  const checker = decider ? " The checker also receives screenshots for risk checks." : "";
  return {
    fields,
    question: "Allow Otherside to use this Mac's screen, pointer and keyboard for this goal?",
    reason: `${disclosure}${checker} ${reason ?? "Stop with /computer-use stop; revoke with /computer-use off."}`,
  };
}

function modelLabel({ model, provider, effort }: z.output<typeof route>): string {
  const suffix = effort ? ` (${effort} effort)` : "";
  return `${provider} / ${model}${suffix}`;
}

function duration(ms: number): string {
  const seconds = ms / 1000;
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return `${seconds}s`;
  const remaining = (ms % 60_000) / 1000;
  return remaining ? `${minutes}m ${remaining}s` : `${minutes}m`;
}

function operationReview(input: unknown, reason?: string): Review | undefined {
  const parsed = operation.safeParse(input);
  if (!parsed.success || !isDeepStrictEqual(parsed.data, input)) return;
  const { command, app, reason: why } = parsed.data;
  return {
    fields: [
      ["Action", quote(command)],
      ["Frontmost app (untrusted)", quote(app)],
      ["Reason", quote(why)],
    ],
    question: "Allow this exact action once?",
    reason: reason ?? "Decline if the target or effect is unclear.",
  };
}

function quote(value: string): string {
  return JSON.stringify(value).replace(
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/gu,
    (char) => `\\u{${char.codePointAt(0)?.toString(16)}}`,
  );
}

function fieldRows([label, value]: Field, width: number): string[] {
  const prefix = `${label}: `;
  const continuation = `${Glyph.boxPipe} `;
  // Word wrapping drops spaces. Keep every cell, marking continuations as data, not prompts.
  return splitByColumnWidth(prefix + value, Math.max(1, width - stringWidth(continuation))).map(
    ({ text }, index) => {
      if (index > 0) return renderTextWithStyles(continuation + text, { color: Color.text });
      const lead = text.slice(0, prefix.length);
      return (
        renderTextWithStyles(lead, { color: Color.text, bold: true }) +
        renderTextWithStyles(text.slice(lead.length), { color: Color.text })
      );
    },
  );
}
