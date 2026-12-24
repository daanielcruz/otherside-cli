import type { ToolSchema } from "@/engine/tools/contract.ts";
import { agentFieldsWithheld } from "@/engine/tools/dynamic/agent-options.ts";
import { buildAgentDescription } from "@/harness/tools/Agent/description.ts";
import tool from "@/harness/tools/Agent/tool.json" with { type: "json" };
import { isAgentAutoBackgroundEnabled } from "@/kernel/config/agent-auto-background.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

export { buildAgentDescription };

export interface AgentRow {
  agentType: string;
  whenToUse: string;
  whenToUseLean?: string;
  toolsLabel: string;
}

export function formatAgentRow(row: AgentRow, lean = false): string {
  const blurb = lean ? (row.whenToUseLean ?? row.whenToUse) : row.whenToUse;
  return `- ${row.agentType}: ${blurb} (Tools: ${row.toolsLabel})`;
}

const WORKTREE_ISOLATION_DESCRIPTION =
  'Isolation mode. "worktree" creates a temporary git worktree so the agent works on an isolated copy of the repo.';
const CURRENT_PROVIDER_MODEL_ROUTING =
  "Concrete model override on the current provider. Takes precedence over the agent definition's model frontmatter. If omitted, uses the agent definition's model or inherits from the parent model. Not valid for subagent_type: \"fork\" — a fork route is a provider+model pair and `provider` is unavailable while orchestration is disabled, so a fork inherits the parent route.";

// Only the main agent is offered the fork subagent type, so only its effort
// parameter says what a fork does with it.
const FORK_EFFORT_NOTE = ' Ignored for subagent_type: "fork": a fork runs at your own effort.';

function schemaWithModelGuidance(multiProvider: boolean) {
  const schema = structuredClone(tool.inputSchema);
  const routing = multiProvider
    ? tool.inputSchema.properties.model.description
    : CURRENT_PROVIDER_MODEL_ROUTING;
  schema.properties.model.description = `${tool.description.modelCost} ${routing}`;
  return schema;
}

export function buildAgentInputSchema(
  provider?: ProviderId,
  multiProvider = false,
  mainAgent = true,
): Record<string, unknown> {
  const schema = schemaWithModelGuidance(multiProvider);
  const properties: Record<string, unknown> = schema.properties;
  for (const field of agentFieldsWithheld(multiProvider)) delete properties[field];
  if (mainAgent) {
    const effort = properties.effort as { description: string };
    properties.effort = { ...effort, description: `${effort.description}${FORK_EFFORT_NOTE}` };
  }
  if (isAgentAutoBackgroundEnabled()) delete properties.run_in_background;
  if (provider !== "anthropic") {
    properties.isolation = {
      description: WORKTREE_ISOLATION_DESCRIPTION,
      type: "string",
      enum: ["worktree"],
    };
  }
  return schema;
}

// Local execution keeps the superset so unsupported provider-visible values can
// reach Agent.run and return a precise error. The translator builds the narrower
// per-provider wire schema through buildAgentInputSchema on every request.
export const AGENT_INPUT_SCHEMA_SHARED = schemaWithModelGuidance(true);

export const AgentSchema = {
  name: tool.name,
  description: buildAgentDescription({ lean: true }),
  inputSchema: AGENT_INPUT_SCHEMA_SHARED,
} satisfies ToolSchema;
