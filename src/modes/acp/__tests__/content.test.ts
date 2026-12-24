import { expect, test } from "bun:test";
import { Session } from "@/engine/session/record/state.ts";
import type { PromptContent } from "@/modes/acp/protocol/schema.ts";
import { originalPrompt, promptBlocks } from "@/modes/acp/turn/content.ts";
import { ConversationRecords } from "@/modes/acp/turn/records.ts";

const image: PromptContent = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
const prompts: PromptContent[][] = [
  [{ type: "text", text: "" }],
  [{ type: "text", text: "" }, image],
  [image, { type: "text", text: "after image" }],
  [
    { type: "text", text: "first" },
    { type: "text", text: "second" },
  ],
  [{ type: "resource", resource: { uri: "fixture:context", text: "context" } }],
  [image],
];
for (const [index, prompt] of prompts.entries())
  test(`restores original composer content ${index} from a delivered steer`, () => {
    const records = new ConversationRecords(new Session("content-fixture", process.cwd()), {
      provider: "anthropic",
      model: "fixture",
      effort: null,
      fastMode: false,
      permissionMode: "default",
      multiProvider: false,
    });
    const record = records.promptRecord(promptBlocks(prompt), crypto.randomUUID(), prompt);
    expect(
      originalPrompt({
        ...record,
        queueId: "delivery",
        inlineImages: promptBlocks(prompt).filter((block) => block.type === "image"),
        modelContent: [{ type: "text", text: "framed model input" }],
      }),
    ).toEqual(prompt);
  });
