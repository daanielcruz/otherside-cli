import { PROVIDER_ID_VALUES } from "@/kernel/std/types/provider-ids.ts";
import type { WorkflowEventRecord, WorkflowOutputRecord } from "../history/run-ledger.ts";
import type { AgentTranscript } from "../transcript/types.ts";
import { trimWorkflowPreview } from "./agent-display.ts";
import { isPlainObject } from "./agent-options.ts";
import type { WorkflowAgentEvent } from "./bridge-contract.ts";

function readTranscript(value: unknown): AgentTranscript | undefined {
  if (
    !isPlainObject(value) ||
    typeof value.agentId !== "string" ||
    typeof value.prompt !== "string" ||
    typeof value.finalText !== "string" ||
    !Array.isArray(value.toolCalls)
  )
    return undefined;
  const toolCalls = value.toolCalls.flatMap((call) =>
    isPlainObject(call) && typeof call.name === "string" && typeof call.summary === "string"
      ? [{ name: call.name, summary: call.summary }]
      : [],
  );
  if (toolCalls.length !== value.toolCalls.length) return undefined;
  return { agentId: value.agentId, prompt: value.prompt, finalText: value.finalText, toolCalls };
}

export function recoveredAgentProgress(
  outputs: Map<string, WorkflowOutputRecord>,
  events: WorkflowEventRecord[],
): Map<string, WorkflowAgentEvent> {
  const recovered = new Map<string, WorkflowAgentEvent>();
  const byAgent = new Map<string, WorkflowAgentEvent>();
  for (const [taskId, output] of outputs) {
    let progress = byAgent.get(output.agentId);
    if (!progress) {
      const success = events.find(
        (event) =>
          event.taskId === taskId &&
          (event.type === "succeeded" || event.type === "late_completion"),
      );
      const data = isPlainObject(success?.data) ? success.data : {};
      const provider = PROVIDER_ID_VALUES.find((provider) => provider === success?.route?.provider);
      const preview = trimWorkflowPreview(output.result);
      const transcript = readTranscript(data.transcript);
      progress = {
        index: byAgent.size + 1,
        taskId,
        agentId: output.agentId,
        label: typeof data.label === "string" ? data.label : output.agentId,
        state: "done",
        historical: true,
        ...(transcript ? { transcript } : {}),
        ...(typeof data.tokens === "number" ? { tokens: data.tokens } : {}),
        ...(typeof data.prompt === "string" ? { prompt: data.prompt } : {}),
        ...(typeof data.phaseTitle === "string" ? { phaseTitle: data.phaseTitle } : {}),
        ...(provider && success?.route
          ? {
              route: { provider, model: success.route.model },
              provider,
              model: success.route.model,
            }
          : {}),
        ...(preview !== undefined ? { resultPreview: preview } : {}),
      };
      byAgent.set(output.agentId, progress);
    }
    recovered.set(taskId, progress);
  }
  for (const event of events) {
    if (
      (event.type !== "failed" && event.type !== "skipped") ||
      !event.taskId ||
      outputs.has(event.taskId)
    )
      continue;
    const data = isPlainObject(event.data) ? event.data : {};
    const provider = PROVIDER_ID_VALUES.find((provider) => provider === event.route?.provider);
    const index =
      recovered.get(event.taskId)?.index ??
      new Set([...recovered.values()].map((row) => row.index)).size + 1;
    recovered.set(event.taskId, {
      index,
      taskId: event.taskId,
      state: "error",
      label: typeof data.label === "string" ? data.label : (event.agentId ?? event.taskId),
      ...(event.agentId ? { agentId: event.agentId } : {}),
      ...(event.category ? { failureCategory: event.category } : {}),
      ...(event.type === "skipped" ? { skipped: true } : {}),
      ...(typeof data.prompt === "string" ? { prompt: data.prompt } : {}),
      ...(typeof data.phaseTitle === "string" ? { phaseTitle: data.phaseTitle } : {}),
      ...(provider && event.route
        ? { route: { provider, model: event.route.model }, provider, model: event.route.model }
        : {}),
      ...(event.message ? { resultPreview: event.message } : {}),
    });
  }
  return recovered;
}
