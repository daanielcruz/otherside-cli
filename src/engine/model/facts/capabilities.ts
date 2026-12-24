import { baseModelId } from "@/engine/model/facts/base-model-id.ts";
import { VISION_MODEL_IDS as OPENCODE_GO_VISION_MODELS } from "@/engine/providers/opencode-go/routes.ts";
import type { ContentBlock, Message } from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

export type ProviderVisionKind = "vision" | "hybrid" | "none";

export const PROVIDER_VISION: Record<ProviderId, ProviderVisionKind> = {
  anthropic: "vision",
  antigravity: "vision",
  codex: "vision",
  kimi: "vision",
  zai: "vision",
  xai: "hybrid",
  minimax: "hybrid",
  deepseek: "vision",
  openai: "none",
  "opencode-go": "vision",
  "google-cloud": "vision",
  "aws-bedrock": "vision",
};

const NATIVE_VISION_MODELS: Partial<Record<ProviderId, readonly string[]>> = {
  zai: ["glm-5.4", "glm-5.2", "glm-5.3-flash"],
  deepseek: ["deepseek-flash", "deepseek-v4-flash"],
  minimax: ["minimax-m3.1-flash", "minimax-m3.1-flash-preview"],
  "opencode-go": OPENCODE_GO_VISION_MODELS,
};

const HYBRID_PARSER_MODELS: Partial<Record<ProviderId, string>> = {
  minimax: "minimax-m3",
  xai: "grok-4.6",
};

// A context-window suffix (`[1m]`) names the same model, so it sees what the model sees.
export function isVisionCapable(provider: ProviderId, model?: string): boolean {
  const base = model === undefined ? undefined : baseModelId(model);
  switch (PROVIDER_VISION[provider]) {
    case "vision": {
      const modelAllowlist = NATIVE_VISION_MODELS[provider];
      return modelAllowlist === undefined || base === undefined || modelAllowlist.includes(base);
    }
    case "none":
      return false;
    case "hybrid":
      return (
        base !== undefined &&
        (HYBRID_PARSER_MODELS[provider] === base ||
          NATIVE_VISION_MODELS[provider]?.includes(base) === true)
      );
  }
}

export function visionParserModel(provider: ProviderId): string | undefined {
  return HYBRID_PARSER_MODELS[provider];
}

export function nativeVisionModel(provider: ProviderId): string | null {
  return visionParserModel(provider) ?? null;
}

export function canAutoRoute(provider: ProviderId): boolean {
  return PROVIDER_VISION[provider] === "hybrid";
}

export const NON_VISION_IMAGE_PLACEHOLDER =
  "[image redacted: active model cannot read images and no vision parser is configured.]";

export function stripNonVisionImages(messages: Message[]): Message[] {
  return messages.map((message) => {
    if (!messageHasImage(message)) return message;
    const next: ContentBlock[] = [];
    for (const block of message.content) {
      if (block.type === "image") {
        next.push({ type: "text", text: NON_VISION_IMAGE_PLACEHOLDER });
      } else if (block.type === "tool_result" && Array.isArray(block.content)) {
        const content = block.content.map((part) =>
          part.type === "image"
            ? ({ type: "text", text: NON_VISION_IMAGE_PLACEHOLDER } as const)
            : part,
        );
        next.push({ ...block, content });
      } else {
        next.push(block);
      }
    }
    return { ...message, content: next };
  });
}

export function messageHasImage(message: Message): boolean {
  for (const block of message.content) {
    if (block.type === "image") return true;
    if (block.type === "tool_result" && Array.isArray(block.content)) {
      if (block.content.some((part) => part.type === "image")) return true;
    }
  }
  return false;
}
