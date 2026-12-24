import type { ToolProgressSink } from "@/kernel/std/types/events.ts";
import type { ToolResult } from "@/kernel/std/types/message.ts";

/**
 * How one `tools/call` ended. A call that reached the server and got an answer
 * `returned` — its result may still be a tool error (`is_error`). A call that
 * never produced an answer `failed`: `aborted` when its signal stopped it.
 */
export type McpCallOutcome =
  | { kind: "returned"; result: ToolResult }
  | { kind: "failed"; message: string; aborted: boolean };

export interface McpCallStart {
  signal: AbortSignal | undefined;
  progressSink: ToolProgressSink | undefined;
}

/** One MCP tool call about to run, with everything a runner needs to place it. */
export interface McpToolCall {
  serverName: string;
  toolName: string;
  toolUseId: string;
  transportType: string | undefined;
  /** The agent that made the call; absent for the main conversation. */
  ownerId: string | undefined;
  sessionId: string;
  cwd: string;
  signal: AbortSignal | undefined;
  progressSink: ToolProgressSink | undefined;
  start: (options: McpCallStart) => Promise<McpCallOutcome>;
}

export type McpCallRunner = (call: McpToolCall) => Promise<ToolResult>;

const INTERRUPTED = "Interrupted by user";

/** The tool result a settled call gives back to the turn that made it. */
export function toolResultOfOutcome(toolUseId: string, outcome: McpCallOutcome): ToolResult {
  if (outcome.kind === "returned") return outcome.result;
  const content = outcome.aborted ? INTERRUPTED : outcome.message;
  return { tool_use_id: toolUseId, content, is_error: true };
}

async function runInForeground(call: McpToolCall): Promise<ToolResult> {
  const outcome = await call.start({ signal: call.signal, progressSink: call.progressSink });
  return toolResultOfOutcome(call.toolUseId, outcome);
}

let activeRunner: McpCallRunner = runInForeground;

/**
 * Installs the runner every MCP tool call goes through; the returned function
 * restores the plain foreground runner. Only the session layer installs one.
 */
export function installMcpCallRunner(runner: McpCallRunner): () => void {
  activeRunner = runner;
  return () => {
    if (activeRunner === runner) activeRunner = runInForeground;
  };
}

export function runMcpToolCall(call: McpToolCall): Promise<ToolResult> {
  return activeRunner(call);
}
