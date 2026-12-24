import { createWorkflowAgentExecution } from "./agent-execution.ts";
import type { WorkflowSubagentBridge, WorkflowSubagentBridgeOptions } from "./bridge-contract.ts";
import { createWorkflowCacheReplay } from "./cache-replay.ts";
import { createWorkflowCombinators } from "./combinators.ts";

export { setWorkflowForkRunnerForTests } from "./agent-execution.ts";
export {
  WORKFLOW_MAX_AGENTS,
  WORKFLOW_MAX_PARALLEL_ITEMS,
  type WorkflowAgentEvent,
  type WorkflowAgentModelContextDetail,
  type WorkflowSubagentBridge,
  type WorkflowSubagentBridgeOptions,
} from "./bridge-contract.ts";

export async function createWorkflowSubagentBridge(
  options: WorkflowSubagentBridgeOptions,
): Promise<WorkflowSubagentBridge> {
  const cacheReplay = createWorkflowCacheReplay();
  const execution = createWorkflowAgentExecution(options, cacheReplay);
  const combinators = createWorkflowCombinators(options, cacheReplay);
  let closed = false;
  const pending = new Set<Promise<unknown>>();
  return {
    close: async () => {
      closed = true;
      await Promise.allSettled([...pending]);
    },
    agent: (prompt, agentOptions) => {
      if (closed) return Promise.reject(new Error("Workflow bridge is closed."));
      const work = execution.runAgent(prompt, agentOptions);
      pending.add(work);
      void work.then(
        () => pending.delete(work),
        () => pending.delete(work),
      );
      return work;
    },
    parallel: combinators.runParallel,
    pipeline: combinators.runPipeline,
    agentCount: execution.agentCount,
  };
}
