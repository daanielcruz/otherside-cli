import schema from "@/harness/tools/ComputerUse/tool.json" with { type: "json" };
import { parseRuleValueText } from "@/kernel/permissions/types.ts";

export function revokeComputerUseSessionRules(sessionRules: Set<string>): void {
  for (const rule of sessionRules) {
    if (parseRuleValueText(rule)?.toolName === schema.name) sessionRules.delete(rule);
  }
}
