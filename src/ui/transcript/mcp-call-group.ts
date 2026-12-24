import { isMcpToolName } from "@/kernel/mcp/index.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";

type McpCallEntry = Extract<SettledEntry, { kind: "tool" }>;

export function isMcpCallEntry(entry?: SettledEntry): entry is McpCallEntry {
  return entry?.kind === "tool" && isMcpToolName(entry.data.name);
}

export function mcpCallGroupLines(entries: readonly McpCallEntry[], width: number): string[] {
  return entries.flatMap((entry, index) => [
    ...(index === 0 ? [] : [""]),
    ...formatToolLines(entry.data, width, "compact"),
  ]);
}
