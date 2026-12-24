import { CODE_REVIEW_WORKFLOW } from "@/engine/background/workflows/bundled/code-review.ts";
import { DEEP_RESEARCH_WORKFLOW } from "@/engine/background/workflows/bundled/deep-research.ts";
import { QUORUM_WORKFLOW } from "@/engine/background/workflows/bundled/quorum.ts";
import { ULTRAPLAN_WORKFLOW } from "@/engine/background/workflows/bundled/ultraplan.ts";
import type { WorkflowDefinition } from "@/engine/background/workflows/runtime/registry/types.ts";
import { isEnvTruthy } from "@/kernel/std/proc/env.ts";

const BUNDLED_WORKFLOWS: WorkflowDefinition[] = [
  DEEP_RESEARCH_WORKFLOW,
  CODE_REVIEW_WORKFLOW,
  ULTRAPLAN_WORKFLOW,
  QUORUM_WORKFLOW,
];

export function isBundledWorkflowsDisabled(): boolean {
  return isEnvTruthy(process.env.OTHERSIDE_DISABLE_BUNDLED_SKILLS);
}

export function getBundledWorkflows(): WorkflowDefinition[] {
  if (isBundledWorkflowsDisabled()) return [];
  return BUNDLED_WORKFLOWS;
}

/**
 * Whether a built-in workflow runs its agents with Multi-provider on. Matched by
 * the script itself, so a launch by name, by persisted path, or by resume all
 * route the same way — and no edited copy inherits the declaration.
 */
export function bundledWorkflowMultiProvider(script: string): boolean {
  return BUNDLED_WORKFLOWS.find((workflow) => workflow.script === script)?.multiProvider === true;
}
