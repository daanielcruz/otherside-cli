import type { overlayStack as appOverlayStack } from "@/store/overlay-stack/index.ts";
import type { ShowDismissibleError } from "@/ui/app/dispatch/dismissible-error.ts";

export interface ErrorPanelsDeps {
  overlayStack: Pick<typeof appOverlayStack, "open">;
}

export function createErrorPanels(deps: ErrorPanelsDeps): {
  showDismissibleError: ShowDismissibleError;
} {
  return {
    showDismissibleError: (meta) =>
      deps.overlayStack.open("error", {
        meta: { ...meta, retryable: false, actions: [{ id: "cancel", label: "Dismiss" }] },
        onAction: () => {},
      }),
  };
}
