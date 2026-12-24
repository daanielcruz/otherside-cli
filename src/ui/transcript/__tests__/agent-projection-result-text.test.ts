import { describe, expect, it } from "bun:test";
import type { SessionRecord } from "@/engine/session/index.ts";
import { projectAgentTranscript } from "@/ui/transcript/stream/agent-transcript-projection.ts";

const ts = "2026-01-01T00:00:00.000Z";

let blockReads = 0;

function structuredResult(callId: string): SessionRecord {
  return {
    type: "tool_result",
    ts,
    call_id: callId,
    result: [
      {
        type: "text",
        get text() {
          blockReads += 1;
          return `${callId} rows`;
        },
      },
      { type: "text", text: "second block" },
    ],
    is_error: false,
  };
}

const records: SessionRecord[] = [
  { type: "user_message", ts, content: "fetch the issues" },
  {
    type: "tool_call",
    ts,
    call_id: "c1",
    tool_name: "mcp__issues__list",
    args: { state: "open" },
    mcpIdentity: { server: "issues", tool: "list" },
  },
  structuredResult("c1"),
  {
    type: "tool_call",
    ts,
    call_id: "c2",
    tool_name: "mcp__issues__get",
    args: { id: 7 },
    mcpIdentity: { server: "issues", tool: "get" },
  },
  structuredResult("c2"),
];

/** Whether a projection reads the results' blocks to make their display text. */
function readsResultBlocks(project: () => void): boolean {
  blockReads = 0;
  project();
  return blockReads > 0;
}

describe("an agent document's result texts", () => {
  it("projects the same entries with the kept texts as without them", () => {
    const resultTexts = new WeakMap<object, string>();
    const without = projectAgentTranscript(records, true);

    expect(projectAgentTranscript(records, true, undefined, resultTexts)).toEqual(without);
    expect(projectAgentTranscript(records, true, undefined, resultTexts)).toEqual(without);
  });

  it("makes each result's text once across projections of the same records", () => {
    const resultTexts = new WeakMap<object, string>();

    const projectKeepingTexts = () => projectAgentTranscript(records, true, undefined, resultTexts);

    expect(readsResultBlocks(projectKeepingTexts)).toBe(true);
    expect(readsResultBlocks(projectKeepingTexts)).toBe(false);
    expect(readsResultBlocks(() => projectAgentTranscript(records, true))).toBe(true);
  });
});
