import { applyTokens } from "@/harness/composer/tokens.ts";
import tool from "@/harness/tools/Agent/tool.json" with { type: "json" };
import { isAgentAutoBackgroundEnabled } from "@/kernel/config/agent-auto-background.ts";

export interface AgentDescriptionOptions {
  lean?: boolean;
  mainAgent?: boolean;
  /** Open "When to use" with what a delegated agent costs before when to reach for one. */
  delegationCostFirst?: boolean;
}

export function buildAgentDescription(opts: AgentDescriptionOptions = {}): string {
  const { base, whenToUse } = tool.description;
  const intro = applyTokens(opts.lean === false ? base.full : base.lean, {
    "{{WHEN_TO_USE}}": opts.delegationCostFirst ? whenToUse.costFirst : whenToUse.standard,
  });
  return withDelegationGuide(intro, opts.mainAgent);
}

function withDelegationGuide(intro: string, mainAgent = true): string {
  const { background, optionalBackground, fork, promptGuide } = tool.description;
  const autoBackground = isAgentAutoBackgroundEnabled();
  const execution = autoBackground ? background : optionalBackground;
  const auditType = mainAgent ? '  subagent_type: "fork",\n' : "";
  const auditMode = autoBackground ? "" : "  run_in_background: true,\n";
  const sections = [intro, execution.section];
  if (mainAgent) sections.push(fork);
  sections.push(promptGuide);
  return applyTokens(sections.join("\n\n"), {
    "{{EXECUTION_NOTES}}": execution.usage,
    "{{AUDIT_OPTIONS}}": auditType + auditMode,
  });
}
