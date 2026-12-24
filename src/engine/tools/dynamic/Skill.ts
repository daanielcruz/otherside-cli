import type { ToolSchema } from "@/engine/tools/contract.ts";
import tool from "@/harness/tools/Skill/tool.json" with { type: "json" };

export function getSkillToolDescription(opts: { lean?: boolean } = {}): string {
  return opts.lean ? tool.description.lean : tool.description.full;
}

export const SkillSchema = {
  name: tool.name,
  description: getSkillToolDescription({ lean: true }),
  inputSchema: tool.inputSchema,
} satisfies ToolSchema;
