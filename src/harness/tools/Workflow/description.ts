import tool from "@/harness/tools/Workflow/tool.json" with { type: "json" };

const CURRENT_PROVIDER_MODEL_OPTION =
  "opts.model selects a concrete model from the current provider. Default to omitting it — the agent inherits the current route. If the model is unavailable, the call fails instead of selecting another provider.";
const MULTI_PROVIDER_MODEL_OPTION =
  "opts.provider and opts.model select a concrete provider/model pair for this agent call. Default to omitting both — the agent inherits the current route. Explicit pins are literal: if unavailable, the call fails instead of substituting another route.";

const PHASE_OPTION = "Add `model` to a phase entry when that phase uses a specific model override.";

export function baseWorkflowDescription(): string {
  return `${tool.description} ${PHASE_OPTION}`;
}

export function renderWorkflowAuthoringGuide(
  body: string,
  options: { multiProvider: boolean; signature: string },
): string {
  const modelOption = options.multiProvider
    ? MULTI_PROVIDER_MODEL_OPTION
    : CURRENT_PROVIDER_MODEL_OPTION;
  return body
    .replace("{{WORKFLOW_PHASE_OPTION}}", PHASE_OPTION)
    .replace("{{WORKFLOW_AGENT_SIGNATURE}}", options.signature)
    .replace("{{WORKFLOW_MODEL_OPTION}}", modelOption);
}
