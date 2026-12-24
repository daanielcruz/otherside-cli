import { readCommandInvocation } from "@/engine/session/command-invocation.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import type { TranscriptEntry } from "@/ui/transcript/types";

export interface AgentTranscriptView {
  readonly entries: TranscriptEntry[];
  /** The agent is waiting on the model rather than on a tool it already called. */
  readonly llmActive: boolean;
}

export const EMPTY_AGENT_TRANSCRIPT: AgentTranscriptView = { entries: [], llmActive: false };

export function hasInFlightToolCall(records: readonly SessionRecord[]): boolean {
  const resolved = new Set<string>();
  for (const record of records) {
    if (record.type === "tool_result") resolved.add(record.call_id);
  }
  return records.some((record) => record.type === "tool_call" && !resolved.has(record.call_id));
}

/**
 * An agent a command runs as opens with the command's invocation. That message
 * is the agent's brief, not something said in its conversation, so its
 * document starts at what the agent did.
 */
function withoutCommandOpening(records: SessionRecord[]): SessionRecord[] {
  const index = records.findIndex((record) => record.type === "user_message");
  const opening = records[index];
  if (opening?.type !== "user_message" || readCommandInvocation(opening.content) === null) {
    return records;
  }
  return records.toSpliced(index, 1);
}

/**
 * Turn an agent's own session records into the entries its document shows. Tool calls
 * whose child agent is still running are marked backgrounded so the row reads as live
 * work rather than a finished step. A document that keeps its records across
 * projections passes `resultTexts` so each result's display text is made once.
 */
export function projectAgentTranscript(
  records: SessionRecord[],
  isRunning: boolean,
  runningChildCallIds?: ReadonlySet<string>,
  resultTexts?: WeakMap<object, string>,
): AgentTranscriptView {
  const lastActivity = records.findLast(
    (record) =>
      record.type === "user_message" ||
      record.type === "assistant_message" ||
      record.type === "tool_call" ||
      record.type === "tool_result" ||
      record.type === "turn_completion",
  );
  const llmActive =
    isRunning &&
    !hasInFlightToolCall(records) &&
    lastActivity?.type !== "assistant_message" &&
    lastActivity?.type !== "turn_completion";
  const entries = sessionRecordsToTranscript(withoutCommandOpening(records), {
    isRunning,
    includeProducerMetadata: true,
    includeThinking: true,
    ...(resultTexts ? { resultTexts } : {}),
  });
  if (runningChildCallIds !== undefined && runningChildCallIds.size > 0) {
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (entry?.kind !== "tool") continue;
      if (!runningChildCallIds.has(entry.id.slice(2))) continue;
      entries[index] = { ...entry, isBackgrounded: true };
    }
  }
  return { entries, llmActive };
}
