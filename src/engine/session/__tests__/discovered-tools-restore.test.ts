import { afterEach, describe, expect, it } from "bun:test";
import { restoreDiscoveredToolsFromRecords } from "@/engine/session/discovered-tools-restore.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import {
  activeDeferredToolNames,
  announceDeferredTool,
  clearDeferredAnnouncements,
} from "@/engine/tools/deferred.ts";
import { deferredSchemas } from "@/engine/tools/index.ts";

afterEach(() => clearDeferredAnnouncements());

const deferredName = (): string => {
  const name = deferredSchemas()[0]?.name;
  if (name === undefined) throw new Error("no deferred tool registered");
  return name;
};

function searchRecords(result: unknown, isSidechain = false): SessionRecord[] {
  return [
    {
      type: "tool_call",
      ts: "2026-01-01T00:00:00.000Z",
      call_id: "call_search",
      tool_name: "ToolSearch",
      args: { query: "select:anything" },
    },
    {
      type: "tool_result",
      ts: "2026-01-01T00:00:01.000Z",
      call_id: "call_search",
      result,
      is_error: false,
      ...(isSidechain ? { isSidechain: true } : {}),
    },
  ] as SessionRecord[];
}

describe("discovered tools across a resume", () => {
  it("replaces what another conversation loaded with what these records loaded", () => {
    const [first, second] = deferredSchemas().map((schema) => schema.name);
    if (first === undefined || second === undefined) throw new Error("needs two deferred tools");
    announceDeferredTool(first);
    announceDeferredTool(second, "worker");
    restoreDiscoveredToolsFromRecords(
      searchRecords([{ type: "tool_reference", tool_name: second }]),
    );
    expect(activeDeferredToolNames()).toEqual([second]);
    expect(activeDeferredToolNames("worker")).toEqual([second]);
  });

  it("announces the tools a recorded search loaded", () => {
    const name = deferredName();
    restoreDiscoveredToolsFromRecords(searchRecords([{ type: "tool_reference", tool_name: name }]));
    expect(activeDeferredToolNames()).toContain(name);
  });

  it("ignores text results and another agent's searches", () => {
    const name = deferredName();
    restoreDiscoveredToolsFromRecords(searchRecords("No matching deferred tools found"));
    restoreDiscoveredToolsFromRecords(
      searchRecords([{ type: "tool_reference", tool_name: name }], true),
    );
    expect(activeDeferredToolNames()).toEqual([]);
  });

  it("replays the recorded references as reference blocks, not JSON text", () => {
    const name = deferredName();
    const messages = sessionRecordsToMessages(
      searchRecords([{ type: "tool_reference", tool_name: name }]),
    );
    const result = messages
      .flatMap((message) => message.content)
      .find((block) => block.type === "tool_result");
    expect(result?.type === "tool_result" ? result.content : undefined).toEqual([
      { type: "tool_reference", tool_name: name },
    ]);
  });
});
