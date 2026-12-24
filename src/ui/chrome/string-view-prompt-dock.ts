import { isAwaitingDecision } from "@/kernel/channels/awaiting-decision.ts";
import { isPromptHeldByOverlay, overlayStore } from "@/store/overlay-stack/index.ts";
import { type CaretPosition, StringContainer } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { FRAME_BOTTOM_MARGIN } from "@/ui/chrome/string-view-chrome-region.ts";
import { activeCallRows } from "@/ui/chrome/string-view-voice-conversation.ts";
import { isTypingInPrompt } from "@/ui/input/typing-hold.ts";
import { Color } from "@/ui/theme/theme.ts";

const WAITING_REQUEST_LINE = "  Waiting for permission…";

/**
 * The rows under the decision prompts: the prompt bar with its menus, the status
 * rows and the running-agents strip. While a permission request, a question, or an
 * overlay that asks one is open the reader answers it rather than the prompt, so the dock gives
 * its rows up, keeping only the frame's bottom margin, and takes them back on close.
 * A request held back while someone types leaves the prompt in place and says so
 * above it.
 */
export class StringViewPromptDock extends StringContainer {
  private stowed = false;
  private heldLineShown = false;

  override render(width: number): string[] {
    const typing = isTypingInPrompt();
    this.stowed = (isAwaitingDecision() || isPromptHeldByOverlay()) && !typing;
    if (this.stowed) return [...activeCallRows(width), ...FRAME_BOTTOM_MARGIN];
    const rows = super.render(width);
    this.heldLineShown =
      typing && (isAwaitingDecision() || overlayStore.getState().openStack.length > 0);
    if (!this.heldLineShown) return rows;
    return [renderTextWithStyles(WAITING_REQUEST_LINE, { color: Color.muted }), ...rows];
  }

  override caret(width: number): CaretPosition | null {
    if (this.stowed) return null;
    const own = super.caret(width);
    if (own === null || !this.heldLineShown) return own;
    return { row: own.row + 1, column: own.column };
  }
}
