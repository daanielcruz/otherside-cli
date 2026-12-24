import type {
  WorkflowBudgetState,
  WorkflowTokenMeter,
} from "@/engine/background/workflows/runtime/budget/budget.ts";
import type {
  WorkflowDispatchRecord,
  WorkflowEventRecord,
  WorkflowOutputRecord,
  WorkflowRunRecord,
} from "@/engine/background/workflows/runtime/history/run-ledger.ts";
import type { WorkflowAgentAttemptReason } from "@/engine/background/workflows/runtime/store/types.ts";
import type { AgentTranscript } from "@/engine/background/workflows/runtime/transcript/types.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import type { WorkflowForkRunner } from "./fork-retries.ts";
import type { LegacyAgentInput } from "./legacy-import.ts";

export const WORKFLOW_MAX_AGENTS = 1000;
export const WORKFLOW_MAX_PARALLEL_ITEMS = 4096;

export interface WorkflowAgentEvent {
  taskId?: string;
  failureCategory?: import("../failures.ts").WorkflowFailureCategory;
  index: number;
  label: string;
  phaseTitle?: string;
  /** Atomic routing identity (model id). Prefer this for allocation. */
  route?: { provider: ProviderId; model: string };
  signInId?: string | null;
  // Resolved routing provider — allocation falls back here when route is absent.
  // `model` remains the display name for UI rows outside this package.
  provider?: ProviderId;
  model?: string;
  agentType?: string;
  isolation?: "worktree";
  attempt?: number;
  lastAttemptReason?: WorkflowAgentAttemptReason;
  state: "start" | "done" | "error";
  /**
   * The agent is created but still waiting on a concurrency slot. It has no work
   * in flight yet, so the row must not read as running.
   */
  queued?: boolean;
  cached?: boolean;
  historical?: boolean;
  skipped?: boolean;
  stopped?: boolean;
  agentId?: string;
  prompt?: string;
  transcript?: AgentTranscript;
  resultPreview?: string;
  lastToolName?: string;
  lastToolSummary?: string;
  tokens?: number;
  totalTokens?: number;
}

export interface WorkflowSubagentBridgeOptions {
  ctx: RequestContext;
  parentToolCallId: string;
  runId: string;
  signal: AbortSignal;
  onAgentEvent?: (event: WorkflowAgentEvent) => void;
  onUsage?: (usage: {
    eventId: string;
    provider: ProviderId;
    model: string;
    outputTokens: number;
  }) => void;
  onAgentController?: (agentId: string, controller: AbortController | null) => void;
  recordFailure?: (message: string) => void;
  /** Progress/log channel for non-failure notices (e.g. resume respawns). */
  log?: (message: string) => void;
  getCurrentPhase?: () => string | undefined;
  runFork?: WorkflowForkRunner;
  meter?: WorkflowTokenMeter;
  budget?: WorkflowBudgetState;
  runLog?: {
    persistRecord: (record: WorkflowRunRecord) => Promise<void>;
    events?: WorkflowEventRecord[];
    legacyInputs?: Map<string, LegacyAgentInput>;
    outputsByCacheKey: Map<string, WorkflowOutputRecord>;
    dispatchesByCacheKey: Map<string, WorkflowDispatchRecord[]>;
  };
}

export interface WorkflowSubagentBridge {
  agent: (prompt: unknown, options?: unknown) => Promise<unknown>;
  parallel: (thunks: unknown) => Promise<unknown[]>;
  pipeline: (items: unknown, ...stages: unknown[]) => Promise<unknown[]>;
  agentCount: () => number;
  close: () => Promise<void>;
}

export interface WorkflowAgentModelContextDetail {
  ok: boolean;
  ctx: RequestContext;
  error?: string;
}
