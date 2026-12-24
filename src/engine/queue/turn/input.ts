import { canSendNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import { jobRoute, resolveJob } from "@/engine/model/jobs/resolve.ts";
import {
  type ImageParserOptions,
  resolveImagesForNonVision,
} from "@/engine/tools/builtins/image/parse-image.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { imageRefMatches } from "@/kernel/std/paste/ref.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import type { PasteStore } from "@/kernel/std/types/paste.ts";
import type { ProviderId, ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import type { PermissionMode } from "@/kernel/std/types/request.ts";

export interface PastedImageRef {
  id: number;
  data: string;
  mediaType: string;
  localPath?: string;
}

export function extractPastedImages(
  text: string,
  store: Pick<PasteStore, "get">,
): { pastedImages: PastedImageRef[]; imagePasteIds: number[] } {
  const pastedImages: PastedImageRef[] = [];
  const imagePasteIds: number[] = [];
  const seen = new Set<number>();
  for (const { id } of imageRefMatches(text)) {
    if (seen.has(id)) continue;
    seen.add(id);
    const stored = store.get(id);
    if (stored && stored.type === "image" && stored.mediaType) {
      pastedImages.push({
        id,
        data: stored.content,
        mediaType: stored.mediaType,
        ...(stored.sourcePath ? { localPath: stored.sourcePath } : {}),
      });
      imagePasteIds.push(id);
    }
  }
  return { pastedImages, imagePasteIds };
}

/** Whether an image given to `session` is read: by the session itself or by the image reading job. */
export function readsImages(session: ProviderModelRoute, config: UserConfig): boolean {
  return (
    canSendNatively(session.provider, session.model) ||
    resolveJob("imageParsing", { session, config }).target !== null
  );
}

export async function resolveNonVisionImageBlocks(input: {
  blocks: ContentBlock[];
  text: string;
  turnState: {
    provider: ProviderId;
    model: string;
    effort: EffortLevel | null;
    permissionMode: PermissionMode;
  };
  session: { id: string; cwd: string };
  config: UserConfig;
  abortSignal?: AbortSignal;
  onRetryStatus?: ImageParserOptions["onRetryStatus"];
}): Promise<ContentBlock[]> {
  const hasInlineImage = input.blocks.some((block) => block.type === "image");
  if (!hasInlineImage) {
    return input.blocks;
  }

  const session = { provider: input.turnState.provider, model: input.turnState.model };
  if (canSendNatively(session.provider, session.model)) return input.blocks;
  const parser = jobRoute(
    resolveJob("imageParsing", { session, sessionId: input.session.id, config: input.config }),
  );

  if (parser) {
    const orderedPasteIds = imageRefMatches(input.text).map((m) => m.id);
    return resolveImagesForNonVision(
      input.blocks,
      {
        ...session,
        effort: input.turnState.effort,
        permissionMode: input.turnState.permissionMode,
        sessionId: input.session.id,
        cwd: input.session.cwd,
        ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
      },
      {
        route: parser,
        imagePasteIds: orderedPasteIds,
        ...(input.onRetryStatus ? { onRetryStatus: input.onRetryStatus } : {}),
      },
    );
  }

  // Redact
  const placeholder =
    "[image redacted: active model cannot read images and no vision parser is configured.]";
  return input.blocks.map((block) => {
    if (block.type === "image") {
      return { type: "text", text: placeholder };
    }
    return block;
  });
}
