import * as toolsRegistry from "@/engine/tools/registry.ts";
import type { ToolCall } from "@/kernel/std/types/message.ts";

export function isToolConcurrencySafe(call: Pick<ToolCall, "name" | "input">): boolean {
  const safe = toolsRegistry.get(call.name)?.isConcurrencySafe;
  if (typeof safe !== "function") return safe === true;
  try {
    return safe(call.input);
  } catch {
    // An input the tool cannot judge runs on its own.
    return false;
  }
}

export function partitionForConcurrency(calls: ToolCall[]): ToolCall[][] {
  const groups: ToolCall[][] = [];
  let safeRun: ToolCall[] = [];
  for (const call of calls) {
    if (isToolConcurrencySafe(call)) {
      safeRun.push(call);
      continue;
    }
    if (safeRun.length > 0) {
      groups.push(safeRun);
      safeRun = [];
    }
    groups.push([call]);
  }
  if (safeRun.length > 0) groups.push(safeRun);
  return groups;
}
