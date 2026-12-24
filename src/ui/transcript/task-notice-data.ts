import {
  asTaskStopCause,
  MCP_CALL_FAILURES,
  type McpCallFailure,
  type TaskNotificationStatus,
  type TaskStopCause,
} from "@/engine/background/tasks/notification.ts";
import { isWindowFailureCode, type WindowFailureCode } from "@/engine/computer-use/failure.ts";

const TASK_NOTICE_KINDS = ["agent", "shell", "monitor", "workflow", "mcp", "computer-use"] as const;

/** What a `task_notice` row carries about the background task that ended. */
export interface TaskNoticeData {
  taskKind: (typeof TASK_NOTICE_KINDS)[number];
  mcpFailure?: McpCallFailure;
  status: TaskNotificationStatus;
  /** A failed Computer Use task's closed reason. */
  failure?: WindowFailureCode;
  description: string;
  durationMs: number;
  exitCode?: number;
  error?: string;
  taskId?: string;
  /** The tool call that started the task, when the notice names it. */
  toolUseId?: string;
  stopCause?: TaskStopCause;
  commandName?: string;
  result?: string;
  /** An agent's answer given while background work it started still runs. */
  waitsOnOwnWork?: true;
  /** The user stopped every background agent at once. */
  everyAgentStopped?: true;
  /** A monitor's source printed something before it ended. */
  producedOutput?: true;
}

/** The structured notice a row's text holds, or null for a plain-text notice. */
export function parseTaskNotice(text: string): TaskNoticeData | null {
  if (!text.trimStart().startsWith("{")) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const taskKind = TASK_NOTICE_KINDS.find((kind) => kind === record.taskKind) ?? "agent";
  const mcpFailure = MCP_CALL_FAILURES.find((failure) => failure === record.mcpFailure);
  const status =
    record.status === "failed" ? "failed" : record.status === "killed" ? "killed" : "completed";
  const stopCause = asTaskStopCause(record.stopCause);
  return {
    taskKind,
    status,
    ...(isWindowFailureCode(record.failure) ? { failure: record.failure } : {}),
    description: typeof record.description === "string" ? record.description : "",
    durationMs: typeof record.durationMs === "number" ? record.durationMs : 0,
    ...(typeof record.exitCode === "number" ? { exitCode: record.exitCode } : {}),
    ...(typeof record.error === "string" ? { error: record.error } : {}),
    ...(typeof record.taskId === "string" ? { taskId: record.taskId } : {}),
    ...(typeof record.toolUseId === "string" ? { toolUseId: record.toolUseId } : {}),
    ...(stopCause !== undefined ? { stopCause } : {}),
    ...(mcpFailure !== undefined ? { mcpFailure } : {}),
    ...(typeof record.commandName === "string" ? { commandName: record.commandName } : {}),
    ...(typeof record.result === "string" && record.result.trim().length > 0
      ? { result: record.result }
      : {}),
    ...(record.waitsOnOwnWork === true ? { waitsOnOwnWork: true } : {}),
    ...(record.everyAgentStopped === true ? { everyAgentStopped: true } : {}),
    ...(record.producedOutput === true ? { producedOutput: true } : {}),
  };
}
