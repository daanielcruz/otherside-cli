import type { SessionRecord } from "@/engine/session/index.ts";

/** Whether the current turn in the main conversation carries any spoken user words. */
export function turnIsSpoken(records: readonly SessionRecord[]): boolean {
  let sawQueuedInTurn = false;
  let sawToolExchange = false;
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (!record) continue;
    if ("isSidechain" in record && record.isSidechain) continue;
    if ("agentId" in record && record.agentId) continue;
    if (record.type === "tool_result" || record.type === "tool_call") {
      if (sawQueuedInTurn) sawToolExchange = true;
      continue;
    }
    if (record.type === "assistant_message") {
      // An assistant reply with no tool call after it closed an earlier turn.
      if (sawQueuedInTurn && !sawToolExchange) return false;
      sawToolExchange = false;
      continue;
    }
    if (record.type === "api_error") {
      if (sawQueuedInTurn) return false;
      continue;
    }
    if (record.type !== "user_message") continue;
    if (record.isMeta === true || record.modelOnly === true) continue;
    if (record.agentMessage !== undefined || record.content.trim().length === 0) continue;
    if (record.fromVoice === true) return true;
    if (record.queueId !== undefined) {
      sawQueuedInTurn = true;
      continue;
    }
    return false;
  }
  return false;
}
