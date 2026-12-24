import type { TranscriptScreen } from "@/store/app-store/slices/view.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { KeyContext } from "@/ui/keys/actions.ts";
import { lookupKey } from "@/ui/keys/resolver.ts";

export type TranscriptInputAction = "toggle-screen" | "toggle-all" | "exit";

/** The detailed transcript answers its own keys first; the prompt screen only opens it. */
const CONTEXTS: Record<TranscriptScreen, readonly KeyContext[]> = {
  prompt: ["app"],
  detailed: ["transcript", "app"],
};

export function transcriptInputAction(
  key: KeyEventData,
  screen: TranscriptScreen,
): TranscriptInputAction | null {
  const resolved = lookupKey({ key, contexts: CONTEXTS[screen] });
  if (resolved.kind !== "action") return null;
  switch (resolved.action) {
    case "app:toggleTranscript":
      return "toggle-screen";
    case "transcript:toggleAll":
      return "toggle-all";
    case "transcript:exit":
      return "exit";
    default:
      return null;
  }
}
