import { describe, expect, test } from "bun:test";
import { composeAnthropicMessages } from "@/engine/providers/anthropic/compose.ts";
import { availabilityNoticeBlocks } from "@/engine/session/availability/index.ts";
import type { ComposedHarness } from "@/harness/composer/injections.ts";
import type { AvailabilityNotice } from "@/kernel/std/types/availability-notice.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";

const TOOLS: AvailabilityNotice = {
  builtinTools: { added: ["WebFetch"], restored: [], removed: [] },
};
const INSTRUCTIONS: AvailabilityNotice = {
  instructions: { added: [{ server: "beacon", text: "Use the beacon tools." }], removed: [] },
};
const TOOLS_TEXT =
  'The following deferred tools are now available via ToolSearch. Their schemas are NOT loaded — calling them directly will fail with InputValidationError. Use ToolSearch with query "select:<name>[,<name>...]" to load tool schemas before calling them:\nWebFetch';
const INSTRUCTIONS_TEXT =
  "# MCP Server Instructions\n\nThe following MCP servers have provided instructions for how to use their tools and resources:\n\n## beacon\nUse the beacon tools.";

function harness(overrides: Partial<ComposedHarness> = {}): ComposedHarness {
  return {
    layers: [],
    combined: "",
    systemBlocks: [],
    userPrepend: [],
    midSystemPromotion: "unwrapped",
    midSystemBlocks: [
      { text: "Available agent types for the Agent tool:\n- general", bundleKey: "agent-listing" },
      { text: "Today's date is 2026-10-25.", bundleKey: "current-date" },
    ],
    ...overrides,
  };
}

function notices(notice: AvailabilityNotice): ContentBlock[] {
  return availabilityNoticeBlocks(notice);
}

function roles(messages: Message[]): string[] {
  return messages.map((message) => message.role);
}

function textOf(message: Message | undefined): string {
  return (message?.content ?? []).map((block) => (block.type === "text" ? block.text : "")).join();
}

describe("availability notices on a model that reads reminders as system messages", () => {
  test("the opening notice leads the opening system message, instructions after the agent listing", () => {
    const out = composeAnthropicMessages(
      harness(),
      [
        {
          role: "user",
          content: [
            { type: "text", text: "Map the harbor." },
            ...notices({ ...TOOLS, ...INSTRUCTIONS }),
          ],
        },
      ],
      null,
    );
    expect(roles(out)).toEqual(["system", "user", "system"]);
    expect(out[1]?.content).toEqual([{ type: "text", text: "Map the harbor." }]);
    expect(textOf(out[2])).toBe(
      [
        TOOLS_TEXT,
        "Available agent types for the Agent tool:\n- general",
        INSTRUCTIONS_TEXT,
        "Today's date is 2026-10-25.",
      ].join("\n\n"),
    );
  });

  test("a later notice is its own system message right after the user turn it joined", () => {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "Map the harbor." }] },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: {} }],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_1", content: "mapped" },
          ...notices(TOOLS),
        ],
      },
    ];
    const out = composeAnthropicMessages(harness(), history, null);
    expect(roles(out)).toEqual(["system", "user", "system", "assistant", "user", "system"]);
    expect(out[4]?.content.map((block) => block.type)).toEqual(["tool_result"]);
    expect(textOf(out[5])).toBe(TOOLS_TEXT);
  });

  test("a notice delivered alone reads as a system message with nothing left behind", () => {
    const history: Message[] = [
      { role: "user", content: [{ type: "text", text: "Map the harbor." }] },
      { role: "assistant", content: [{ type: "text", text: "Mapped." }] },
      { role: "user", id: "submission-2", content: [{ type: "text", text: "Again." }] },
      { role: "user", content: notices(TOOLS) },
    ];
    const out = composeAnthropicMessages(harness(), history, null);
    expect(roles(out)).toEqual(["system", "user", "system", "assistant", "user", "system"]);
    expect(textOf(out[4])).toBe("Again.");
    expect(textOf(out[5])).toBe(TOOLS_TEXT);
  });

  test("the wrapped promotion keeps the reminder envelope", () => {
    const out = composeAnthropicMessages(
      harness({ midSystemPromotion: "wrapped" }),
      [
        { role: "user", content: [{ type: "text", text: "Map the harbor." }] },
        { role: "assistant", content: [{ type: "text", text: "Mapped." }] },
        { role: "user", content: [{ type: "text", text: "Again." }, ...notices(TOOLS)] },
      ],
      null,
    );
    expect(textOf(out.at(-1))).toBe(`<system-reminder>\n${TOOLS_TEXT}\n</system-reminder>`);
  });
});

describe("availability notices on a model that reads reminders in the user turn", () => {
  test("the notice stays the last block of the user turn, wrapped", () => {
    const out = composeAnthropicMessages(
      harness({ midSystemPromotion: "off" }),
      [{ role: "user", content: [{ type: "text", text: "Map the harbor." }, ...notices(TOOLS)] }],
      null,
    );
    const user = out.find((message) => message.role === "user");
    const last = user?.content.at(-1);
    expect(last?.type === "text" && last.text).toBe(
      `<system-reminder>\n${TOOLS_TEXT}\n</system-reminder>`,
    );
  });
});
