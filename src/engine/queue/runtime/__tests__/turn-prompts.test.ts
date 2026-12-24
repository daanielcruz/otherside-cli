import { describe, expect, it } from "bun:test";
import { queuedInputParts } from "@/engine/queue/runtime/turn-prompts.ts";
import type { DrainedQueuedMessage } from "@/kernel/std/types/events.ts";

describe("queuedInputParts", () => {
  it("frames a message sent mid-turn and keeps its attachments after the text", () => {
    const image = {
      type: "image" as const,
      source: { type: "base64" as const, media_type: "image/png" as const, data: "AAAA" },
    };
    const message: DrainedQueuedMessage = {
      text: "Keep the old export name.",
      blocks: [{ type: "text", text: "Keep the old export name." }, image],
    };

    const [blocks] = queuedInputParts([message]);

    expect(blocks).toHaveLength(2);
    const first = blocks?.[0];
    expect(first?.type === "text" && first.text).toStartWith(
      "The user sent a new message while you were working:\nKeep the old export name.\n\n",
    );
    expect(blocks?.[1]).toEqual(image);
  });

  it("appends the mid-turn spoken notice after the wrapper, with context only when callerMayNotKnow is set", () => {
    const withContext: DrainedQueuedMessage = {
      text: "Check the other file too.",
      blocks: [{ type: "text", text: "Check the other file too." }],
      fromVoice: true,
      callerMayNotKnow: true,
    };
    const withoutContext: DrainedQueuedMessage = {
      text: "Make it brief.",
      blocks: [{ type: "text", text: "Make it brief." }],
      fromVoice: true,
    };

    const [firstBlocks] = queuedInputParts([withContext]);
    expect(firstBlocks).toEqual([
      {
        type: "text",
        text: [
          "The user sent a new message while you were working:",
          "Check the other file too.",
          "",
          "This is how otherside surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.",
          "",
          "The user's line above came from a voice call that the user started from this session. Speech recognition transcribed it, and the call's voice assistant passed it on. It may join several things said in a row, and a word that makes no sense here may be a misheard one. The user may call you the agent or Claude Code: in that line either name most likely means you yourself, unless the line plainly names another agent or session. The caller may not know of the latest messages above, so do not take that line for an answer to them.",
        ].join("\n"),
      },
    ]);

    const [secondBlocks] = queuedInputParts([withoutContext]);
    expect(secondBlocks).toEqual([
      {
        type: "text",
        text: [
          "The user sent a new message while you were working:",
          "Make it brief.",
          "",
          "This is how otherside surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.",
          "",
          "The user's line above came from a voice call that the user started from this session. Speech recognition transcribed it, and the call's voice assistant passed it on. It may join several things said in a row, and a word that makes no sense here may be a misheard one. The user may call you the agent or Claude Code: in that line either name most likely means you yourself, unless the line plainly names another agent or session.",
        ].join("\n"),
      },
    ]);
  });
});
