import type { McpToolInfo } from "@/kernel/mcp/index.ts";

export const TOOL_DESCRIPTION_MAX_CHARS = 1000;
export const PARAM_DESCRIPTION_MAX_CHARS = 200;

export function toolDisplayName(tool: McpToolInfo): string {
  if (tool.title && tool.title.trim().length > 0) return tool.title.trim();
  return tool.name;
}

export function annotationLabels(tool: McpToolInfo): string[] {
  const labels: string[] = [];
  if (tool.readOnlyHint) labels.push("read-only");
  if (tool.destructiveHint) labels.push("destructive");
  if (tool.openWorldHint) labels.push("open-world");
  return labels;
}

export function annotationText(tool: McpToolInfo): string {
  return annotationLabels(tool).join(", ");
}
