import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  activeDeferredToolNames,
  announceDeferredTool,
  clearDeferredAnnouncements,
  clearDeferredAnnouncementsForScope,
} from "@/engine/tools/deferred.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { isDispatchableForkTool } from "../tool-gates.ts";

const AGENT_SCOPE = "agent-gate-test-1";
const OTHER_AGENT_SCOPE = "agent-gate-test-2";

beforeAll(() => {
  registerAllBuiltins();
});

afterEach(() => {
  clearDeferredAnnouncements();
});

describe("deferred announcements are scoped per agent", () => {
  test("a main-session announcement never appears in an agent scope", () => {
    announceDeferredTool("WebFetch");
    expect(activeDeferredToolNames()).toContain("WebFetch");
    expect(activeDeferredToolNames(AGENT_SCOPE)).not.toContain("WebFetch");
  });

  test("an agent announcement stays in its own scope", () => {
    announceDeferredTool("NotebookEdit", AGENT_SCOPE);
    expect(activeDeferredToolNames(AGENT_SCOPE)).toContain("NotebookEdit");
    expect(activeDeferredToolNames()).not.toContain("NotebookEdit");
    expect(activeDeferredToolNames(OTHER_AGENT_SCOPE)).not.toContain("NotebookEdit");
  });

  test("scope teardown drops only the finished agent's announcements", () => {
    announceDeferredTool("WebFetch");
    announceDeferredTool("NotebookEdit", AGENT_SCOPE);
    clearDeferredAnnouncementsForScope(AGENT_SCOPE);
    expect(activeDeferredToolNames(AGENT_SCOPE)).toEqual([]);
    expect(activeDeferredToolNames()).toContain("WebFetch");
  });
});

describe("fork dispatch gate honors only the agent's own ToolSearch loads", () => {
  const allowSet = new Set(["Bash", "Read", "ToolSearch", "TaskStop"]);

  test("a tool announced by the main session stays denied for the agent", () => {
    announceDeferredTool("WebFetch");
    expect(isDispatchableForkTool("WebFetch", allowSet, { ownerScope: AGENT_SCOPE })).toBe(false);
  });

  test("the same tool becomes dispatchable after the agent's own load", () => {
    announceDeferredTool("WebFetch", AGENT_SCOPE);
    expect(isDispatchableForkTool("WebFetch", allowSet, { ownerScope: AGENT_SCOPE })).toBe(true);
  });

  test("another agent's load never grants dispatch", () => {
    announceDeferredTool("WebFetch", OTHER_AGENT_SCOPE);
    expect(isDispatchableForkTool("WebFetch", allowSet, { ownerScope: AGENT_SCOPE })).toBe(false);
  });

  test("without ToolSearch in the allow set even an own load grants nothing", () => {
    const noSearch = new Set(["Bash", "Read"]);
    announceDeferredTool("WebFetch", AGENT_SCOPE);
    expect(isDispatchableForkTool("WebFetch", noSearch, { ownerScope: AGENT_SCOPE })).toBe(false);
  });

  test("allow-set membership and the null allow set keep working", () => {
    expect(isDispatchableForkTool("Bash", allowSet, { ownerScope: AGENT_SCOPE })).toBe(true);
    expect(isDispatchableForkTool("WebFetch", null, { ownerScope: AGENT_SCOPE })).toBe(true);
  });

  test.each(["ScheduleWakeup", "ComputerUse"])("a fork cannot load or allow %s", (name) => {
    announceDeferredTool(name, AGENT_SCOPE);
    for (const tools of [allowSet, new Set([name]), null]) {
      expect(isDispatchableForkTool(name, tools, { ownerScope: AGENT_SCOPE })).toBe(false);
    }
  });
});
