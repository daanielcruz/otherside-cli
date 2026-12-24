import type { SessionRecord } from "@/engine/session/record/index.ts";
import {
  announceDeferredTool,
  clearDeferredAnnouncementsForScope,
  clearMainDiscoveredTools,
  forgetMainDiscoveredTools,
} from "@/engine/tools/deferred.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";

function searchedToolNames(records: readonly SessionRecord[]): Set<string> {
  const names = new Set<string>();
  for (const record of records) {
    if (record.type === "compaction_mark" && record.isSidechain !== true) {
      for (const name of record.loadedTools ?? []) names.add(name);
    }
    if (record.type !== "tool_result" || record.isSidechain === true) continue;
    if (!Array.isArray(record.result)) continue;
    for (const item of record.result) {
      if (isRecord(item) && item.type === "tool_reference" && typeof item.tool_name === "string") {
        names.add(item.tool_name);
      }
    }
  }
  return names;
}

/**
 * The main conversation has loaded exactly the tools its records say a search
 * returned or a compaction kept: a restart or a switch to another conversation
 * announces those again and drops whatever the previous conversation had loaded.
 */
export function restoreDiscoveredToolsFromRecords(records: readonly SessionRecord[]): void {
  clearMainDiscoveredTools();
  for (const name of searchedToolNames(records)) announceDeferredTool(name);
}

/** The same for a fork: what its own searches loaded, beside the tools it inherited. */
export function restoreForkDiscoveredTools(
  forkId: string,
  records: readonly SessionRecord[],
): void {
  clearDeferredAnnouncementsForScope(forkId);
  for (const name of searchedToolNames(records)) announceDeferredTool(name, forkId);
}

/**
 * Unloads the tools that only removed turns had loaded. A tool the kept turns
 * also searched for stays, and so does one loaded before a compaction dropped
 * its record, since no removed turn accounts for it.
 */
export function forgetDiscoveriesOfRemovedRecords(
  removed: readonly SessionRecord[],
  kept: readonly SessionRecord[],
): void {
  const stillLoaded = searchedToolNames(kept);
  forgetMainDiscoveredTools(
    [...searchedToolNames(removed)].filter((name) => !stillLoaded.has(name)),
  );
}
