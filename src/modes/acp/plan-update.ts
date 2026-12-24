import type { TaskPlanRecord } from "@/engine/session/record/schema.ts";
import type { ProtocolObject, ProtocolVersion } from "@/modes/acp/protocol/types.ts";

/** The session update that carries a historical task list, in the shape each protocol version names. */
export function planUpdate(
  version: ProtocolVersion,
  sessionId: string,
  tasks: TaskPlanRecord["tasks"],
): ProtocolObject {
  const entries = tasks.map((task) => ({
    content: task.subject,
    status: task.status,
    priority: "medium",
  }));
  return version === 2
    ? { sessionUpdate: "plan_update", plan: { type: "items", planId: sessionId, entries } }
    : { sessionUpdate: "plan", entries };
}
