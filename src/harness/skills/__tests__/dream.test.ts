import { describe, expect, test } from "bun:test";
import { compactSummaryUserMessage } from "@/harness/routines/compact/index.ts";
import dreamSkill from "@/harness/skills/dream/SKILL.md" with { type: "text" };

describe("the dream skill", () => {
  test("reads this session's transcript when the conversation it carries starts with a compaction summary", () => {
    const opening = /a message that opens "([^"]+)"/.exec(dreamSkill)?.[1];

    expect(opening).toBeDefined();
    expect(compactSummaryUserMessage("<summary>").startsWith(opening ?? "\0")).toBe(true);
    expect(dreamSkill).toContain("Then search this session's file too");
  });
});
