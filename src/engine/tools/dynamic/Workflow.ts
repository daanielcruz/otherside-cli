import { renderWorkflowAgentSignature } from "@/engine/background/workflows/runtime/subagent/agent-options.ts";
import {
  baseWorkflowDescription,
  renderWorkflowAuthoringGuide,
} from "@/harness/tools/Workflow/description.ts";
import { normalizeWorkflowSizeClass, type WorkflowSizeClass } from "@/kernel/config/config.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export function buildWorkflowDescription(workflowSizeGuideline?: WorkflowSizeClass): string {
  return baseWorkflowDescription() + workflowSizeGuidelineGuidance(workflowSizeGuideline);
}

export function workflowAuthoringPrompt(body: string, ctx: RequestContext): string {
  const multiProvider = ctx.multiProvider === true;
  return renderWorkflowAuthoringGuide(body, {
    multiProvider,
    signature: renderWorkflowAgentSignature(multiProvider),
  });
}

const WORKFLOW_SIZE_AGENT_CAPS: Record<Exclude<WorkflowSizeClass, "unrestricted">, number> = {
  small: 5,
  medium: 10,
  large: 50,
};

export function workflowSizeGuidelineGuidance(value: unknown): string {
  const guideline = normalizeWorkflowSizeClass(value);
  if (guideline === undefined) {
    return `

This session has the default workflow size guideline: medium — keep workflows under ${WORKFLOW_SIZE_AGENT_CAPS.medium} agents. This is a guideline, not a hard limit — follow it unless the user's prompt calls for a different scale. The user can raise or remove it with "Dynamic workflow size" in /config.`;
  }
  if (guideline === "unrestricted") return "";
  const limit = WORKFLOW_SIZE_AGENT_CAPS[guideline];
  return `

A workflow size guideline is configured for this session: ${guideline} — keep workflows under ${limit} agents. This is a guideline, not a hard limit — follow it unless the user's prompt calls for a different scale.`;
}
