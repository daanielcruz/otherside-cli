import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { agentMessageEntry } from "@/engine/agents/agent-message.ts";
import { register, replaceSnapshot, snapshot } from "@/engine/agents/registry.ts";
import type { AgentMessage } from "@/kernel/std/types/agent-message.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { Glyph } from "@/ui/theme/theme.ts";
import { agentMessageLines } from "@/ui/transcript/agent-message-lines.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";

const BODY = [
  "Real negatives found in 4 more requests: availability OK",
  "and the first page carries the comments header.",
  "",
  "- the retry path never reads it",
  "- the cache key ignores it",
  "",
  "Next: confirm the second page.",
].join("\n");
const FROM_AGENT: AgentMessage = {
  addressing: {
    from: {
      kind: "agent",
      id: "ah4ppkgso",
      agentType: "generalist",
      description: "Find the HTTP client in the service",
    },
    to: { kind: "main" },
  },
  body: BODY,
};
const registrySnapshot = snapshot();
beforeAll(() =>
  register({
    id: "generalist",
    name: "Generalist",
    description: "fixture",
    body: "",
    tools: null,
    disallowedTools: null,
    model: {},
    background: false,
    scope: "builtin",
  }),
);
afterAll(() => replaceSnapshot(registrySnapshot));
function rows(
  message: AgentMessage,
  width: number,
  presentation: "compact" | "detailed",
): string[] {
  const entries = mapTranscriptEntries([agentMessageEntry("m1", message)]);
  return renderSettledEntries(width, entries, presentation).slice(1).map(stripAnsi);
}
describe("agent message rows", () => {
  it("identifies an incoming message and folds its markdown after two rows", () => {
    expect(rows(FROM_AGENT, 120, "compact")).toEqual([
      "› Message from Generalist · Find the HTTP client in the service",
      "  └ Real negatives found in 4 more requests: availability OK",
      "    and the first page carries the comments header.",
      "    … +5 lines (ctrl+o to expand)",
    ]);
  });
  it("shows all markdown in the detailed reading", () => {
    const detailed = rows(FROM_AGENT, 120, "detailed").join("\n");
    expect(detailed).toContain("Next: confirm the second page.");
    expect(detailed).toContain("the cache key ignores it");
    expect(detailed).not.toContain("ctrl+o to expand");
  });
  it("wraps narrow rows and long names without overflowing", () => {
    const message = {
      ...FROM_AGENT,
      addressing: {
        ...FROM_AGENT.addressing,
        from: {
          kind: "agent" as const,
          id: "fixture",
          agentType: "a".repeat(90),
          description: "task ".repeat(30),
        },
      },
    };
    for (const width of [20, 40, 80]) {
      for (const presentation of ["compact", "detailed"] as const) {
        for (const row of rows(message, width, presentation))
          expect(stringWidth(row)).toBeLessThanOrEqual(width);
      }
    }
  });
  it("uses single-cell text separators", () => {
    for (const glyph of [
      Glyph.chevronThin.trim(),
      Glyph.arrowRight,
      Glyph.divider.trim(),
      Glyph.boxSharpBottomLeft,
    ]) {
      expect(stringWidth(glyph)).toBe(1);
      expect(stringWidth(glyph, { ambiguousIsNarrow: true })).toBe(1);
    }
  });
  it("hides the viewed recipient and retains a reply mark", () => {
    const message: AgentMessage = {
      addressing: {
        from: { kind: "main" },
        to: { kind: "agent", id: "agent-fixture" },
        replyTo: "msg_17_3",
      },
      body: "Run the suite next.",
    };
    expect(agentMessageLines(message, 72, "compact", "agent-fixture").map(stripAnsi)).toEqual([
      "› Message from main · reply",
      "  └ Run the suite next.",
    ]);
    expect(rows(message, 100, "compact")[0]).toBe("› Message from main → agent-fixture · reply");
  });
  it("shows another recipient before the sender's task", () => {
    const message: AgentMessage = {
      ...FROM_AGENT,
      addressing: {
        ...FROM_AGENT.addressing,
        to: { kind: "agent", id: "aiwyb2u1s" },
        replyTo: "reply-id",
      },
    };
    expect(rows(message, 120, "compact")[0]).toBe(
      "› Message from Generalist → aiwyb2u1s · Find the HTTP client in the service · reply",
    );
  });
  it("names an unidentified sender neutrally", () => {
    const message: AgentMessage = {
      addressing: { from: { kind: "agent", id: "ah4ppkgso" }, to: { kind: "main" } },
      body: "done",
    };
    expect(rows(message, 72, "compact")[0]).toBe("› Message from Agent ah4ppkg");
  });
});
