import { statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { WITHHELD_REFUSAL_TEXT } from "@/engine/contract/defaults/withheld-refusals.ts";
import { investigationTools, READ_ONLY_NOTICE } from "@/engine/tools/investigation/index.ts";
import { runToolLoop, type ToolLoopResult } from "@/engine/transport/tool-loop.ts";
import { uuidv4 } from "@/kernel/std/id.ts";
import { routeId } from "./catalog.ts";
import { requestedRoute } from "./complete.ts";
import { invalidParams, ProtocolError, parseParams } from "./protocol/errors.ts";
import { completeParams } from "./protocol/schema.ts";

const MAX_TIME_LIMIT_MS = 60 * 60_000;
const DEFAULT_TOOL_TURNS = 40;
const MAX_TOOL_TURNS = 200;

export const INVESTIGATION_TIME_LIMIT = -32001;
export const INVESTIGATION_TURN_LIMIT = -32002;
export const INVESTIGATION_CONTEXT_LIMIT = -32003;

const investigateParams = completeParams.extend({
  cwd: z.string().min(1).refine(isAbsolute, "Expected an absolute path"),
  timeoutMs: z.number().int().positive().max(MAX_TIME_LIMIT_MS),
  maxToolTurns: z.number().int().positive().max(MAX_TOOL_TURNS).optional(),
});

export async function investigate(params: unknown, signal?: AbortSignal) {
  const input = parseParams(investigateParams, params);
  const { route, effort } = await requestedRoute(input);
  if (!isDirectory(input.cwd)) invalidParams(`${input.cwd} is not a directory.`);
  const timeLimit = AbortSignal.timeout(input.timeoutMs);
  const run = signal ? AbortSignal.any([signal, timeLimit]) : timeLimit;
  const maxToolTurns = input.maxToolTurns ?? DEFAULT_TOOL_TURNS;
  let result: ToolLoopResult;
  try {
    run.throwIfAborted();
    result = await runToolLoop(
      {
        ...route,
        effort: null,
        permissionMode: "default",
        cwd: input.cwd,
        sessionId: `acp-investigation-${uuidv4()}`,
        abortSignal: run,
      },
      {
        systemPrompt: [input.system, READ_ONLY_NOTICE].filter(Boolean).join("\n\n"),
        userPrompt: input.prompt,
        tools: investigationTools(input.cwd),
        maxToolTurns,
        ...(effort !== undefined ? { effort, disableThinking: false } : {}),
        ...(input.maxOutputTokens !== undefined ? { maxOutputTokens: input.maxOutputTokens } : {}),
      },
    );
  } catch {
    result = { kind: "failed", error: WITHHELD_REFUSAL_TEXT };
  }
  if (signal?.aborted) throw new ProtocolError(-32800, "Request cancelled.");
  if (timeLimit.aborted)
    throw new ProtocolError(
      INVESTIGATION_TIME_LIMIT,
      `The investigation reached its ${input.timeoutMs} ms time limit.`,
      { reason: "timeLimit" },
    );
  if (result.kind === "turn_limit")
    throw new ProtocolError(
      INVESTIGATION_TURN_LIMIT,
      `The investigation used its ${maxToolTurns} tool turns without answering.`,
      { reason: "turnLimit" },
    );
  if (result.kind === "context_limit")
    throw new ProtocolError(
      INVESTIGATION_CONTEXT_LIMIT,
      "The investigation filled the model's context without answering.",
      { reason: "contextLimit" },
    );
  if (result.kind === "failed") throw new ProtocolError(-32603, WITHHELD_REFUSAL_TEXT);
  return { text: result.text, model: routeId(route) };
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
