import { reviewFolderTrust } from "@/engine/folder-trust/held-content.ts";
import { setPathTrusted, trustForThisSession } from "@/kernel/config/project-trust.ts";
import { overlayStack } from "@/store/overlay-stack/index.ts";
import type { FolderTrustSituation } from "@/ui/panels/folder-trust/content.ts";
import type { FolderTrustAnswer } from "@/ui/panels/folder-trust/string-view.ts";

export const UNSAVED_TRUST_NOTICE =
  "Couldn't save that choice to your Otherside settings, so you'll be asked again next time.";

/** Asks whether `folder` is trusted, listing what its own files would apply once it is. */
export function askFolderTrust(
  folder: string,
  situation: FolderTrustSituation,
): Promise<FolderTrustAnswer> {
  const { items } = reviewFolderTrust(folder);
  return new Promise((resolve) => {
    overlayStack.open("folderTrust", { folder, situation, items, onDone: resolve });
  });
}

/**
 * Saves the trust just given to `folder`. When the settings file cannot take it,
 * the folder stays trusted for this session and the notice saying so is returned.
 */
export async function keepFolderTrust(folder: string): Promise<string | null> {
  try {
    await setPathTrusted(folder);
    return null;
  } catch {
    trustForThisSession(folder);
    return UNSAVED_TRUST_NOTICE;
  }
}
