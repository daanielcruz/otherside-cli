import { describe, expect, it } from "bun:test";
import {
  PROMPTS_CHANGED_NOTICE,
  RESOURCES_CHANGED_NOTICE,
  TOOLS_CHANGED_NOTICE,
} from "@/kernel/mcp/protocol/constants.ts";
import { announcedListChanges, watchesNotice } from "@/kernel/mcp/protocol/list-changes.ts";

describe("which list changes a server may announce", () => {
  it("a tool list change only when the server says it announces them", () => {
    expect(watchesNotice(TOOLS_CHANGED_NOTICE, { tools: { listChanged: true } })).toBe(true);
    expect(watchesNotice(TOOLS_CHANGED_NOTICE, { tools: {} })).toBe(false);
    expect(watchesNotice(TOOLS_CHANGED_NOTICE, { tools: true })).toBe(false);
    expect(watchesNotice(TOOLS_CHANGED_NOTICE, {})).toBe(false);
  });

  it("a prompt or resource list change as soon as the server offers that list", () => {
    expect(watchesNotice(PROMPTS_CHANGED_NOTICE, { prompts: {} })).toBe(true);
    expect(watchesNotice(RESOURCES_CHANGED_NOTICE, { resources: true })).toBe(true);
    expect(watchesNotice(PROMPTS_CHANGED_NOTICE, { tools: { listChanged: true } })).toBe(false);
    expect(watchesNotice(RESOURCES_CHANGED_NOTICE, { prompts: {} })).toBe(false);
  });

  it("nothing before the server has said what it offers", () => {
    expect(watchesNotice(TOOLS_CHANGED_NOTICE, null)).toBe(false);
  });

  it("any other notice, whatever was declared", () => {
    expect(watchesNotice("notifications/message", null)).toBe(true);
    expect(watchesNotice("notifications/progress", {})).toBe(true);
  });

  it("names the changes a server says it announces", () => {
    expect(
      announcedListChanges({
        tools: { listChanged: true },
        prompts: {},
        resources: { listChanged: true, subscribe: true },
      }),
    ).toEqual([TOOLS_CHANGED_NOTICE, RESOURCES_CHANGED_NOTICE]);
    expect(announcedListChanges(null)).toEqual([]);
  });
});
