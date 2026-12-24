import type { UserMessageRecord } from "@/engine/session/record/schema.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { type PromptContent, promptParams } from "@/modes/acp/protocol/schema.ts";

export function promptAttachments(
  prompt: PromptContent[] | undefined,
): Pick<UserMessageRecord, "attachments"> {
  if (!prompt) return {};
  const canonical = prompt.every(
    (block, index) =>
      block.type === "image" || (block.type === "text" && index === 0 && block.text.length > 0),
  );
  return canonical ? {} : { attachments: [{ type: "acp_prompt", prompt }] };
}

export function originalPrompt(record: UserMessageRecord): PromptContent[] {
  for (const attachment of record.attachments ?? []) {
    if (!isRecord(attachment) || attachment.type !== "acp_prompt") continue;
    const parsed = promptParams.shape.prompt.safeParse(attachment.prompt);
    if (parsed.success) return parsed.data;
  }
  const blocks = record.queueId
    ? [
        ...(record.content ? [{ type: "text" as const, text: record.content }] : []),
        ...(record.inlineImages ?? []),
      ]
    : (record.modelContent ?? [
        { type: "text" as const, text: record.content },
        ...(record.inlineImages ?? []),
      ]);
  return blocks.flatMap((block): PromptContent[] => {
    if (block.type === "text") return [{ type: "text", text: block.text }];
    if (block.type === "image")
      return [{ type: "image", data: block.source.data, mimeType: block.source.media_type }];
    return [];
  });
}

/** The prompt's text as its user message records it. */
export function promptText(prompt: PromptContent[]): string {
  return recordedText(promptBlocks(prompt));
}

export function recordedText(blocks: readonly ContentBlock[]): string {
  return blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

export function promptBlocks(prompt: PromptContent[]): ContentBlock[] {
  return prompt.map((block): ContentBlock => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image")
      return {
        type: "image",
        source: { type: "base64", media_type: block.mimeType, data: block.data },
      };
    if (block.type === "resource_link")
      return {
        type: "text",
        text: `${block.name}: ${block.uri}${block.description ? `\n${block.description}` : ""}`,
      };
    const resource = block.resource;
    if ("text" in resource) return { type: "text", text: `${resource.uri}\n${resource.text}` };
    return {
      type: "image",
      source: { type: "base64", media_type: resource.mimeType, data: resource.blob },
    };
  });
}
