import { expect, test } from "bun:test";
import {
  activeDeferredToolNames,
  announceDeferredTool,
  clearDeferredAnnouncements,
  clearMainDiscoveredTools,
} from "@/engine/tools/deferred.ts";

test("clears main discovery without changing agent discovery", () => {
  try {
    announceDeferredTool("WebFetch");
    announceDeferredTool("WebSearch", "worker");
    clearMainDiscoveredTools();
    expect(activeDeferredToolNames()).toEqual([]);
    expect(activeDeferredToolNames("worker")).toEqual(["WebSearch"]);
  } finally {
    clearDeferredAnnouncements();
  }
});
