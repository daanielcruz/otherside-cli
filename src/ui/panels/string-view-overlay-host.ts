import { exitHintStore } from "@/store/exit-hint/index.ts";
import {
  type OverlayEntry,
  type OverlayName,
  overlayStack,
  overlayStore,
} from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type {
  CaretPosition,
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import type { StringFocusTarget } from "@/terminal-runtime/string-view/focus.js";
import { isCtrlC, SYNTHETIC_ESCAPE } from "@/ui/chrome/panel-keys.ts";
import { mayTakeKeyboard, subscribeTypingHold } from "@/ui/input/typing-hold.ts";
import { createStringViewPanel, isPortedOverlay } from "@/ui/panels/string-view-registry.ts";
import type { OverlayOpenProps, StringViewPanel } from "@/ui/panels/string-view-types.ts";

/**
 * Hosts the top footer panel on the string model. It watches the overlay stack and,
 * when the top overlay has a string-view surface, mounts that panel with any open-time
 * props from the stack entry, claims focus so keys route to it, and renders its lines
 * in place of the chrome footer. When the overlay closes it tears the panel down and
 * returns focus to the prompt. Overlays without a string-view surface render nothing
 * here (keys stay with the prompt) until they are ported.
 */
export class StringViewOverlayHost implements StringComponent, StringFocusTarget {
  private ctx: StringViewContext | undefined;
  private unsub: (() => void) | undefined;
  private unsubTyping: (() => void) | undefined;
  private unsubExitHint: (() => void) | undefined;
  private active: { entry: OverlayEntry; panel: StringViewPanel } | undefined;
  private focused = false;

  mount(ctx: StringViewContext): void {
    this.unmount();
    this.ctx = ctx;
    this.unsub = overlayStore.subscribe(() => this.sync());
    this.unsubTyping = subscribeTypingHold(() => this.sync());
    this.unsubExitHint = exitHintStore.subscribe(() => {
      if (this.active) this.ctx?.requestRender();
    });
    this.sync();
  }

  unmount(): void {
    this.unsub?.();
    this.unsub = undefined;
    this.unsubTyping?.();
    this.unsubTyping = undefined;
    this.unsubExitHint?.();
    this.unsubExitHint = undefined;
    // Silent: the session is ending, and a line about a panel closing beneath
    // that is not something anyone will read.
    this.teardown();
    this.ctx = undefined;
  }

  render(width: number): string[] {
    return this.active ? this.active.panel.render(width) : [];
  }

  caret(width: number): CaretPosition | null {
    return this.active?.panel.caret?.(width) ?? null;
  }

  hasMountedPanel(): boolean {
    return !!this.active;
  }

  /** Whether the mounted panel is claiming the whole frame right now. */
  isFullscreen(): boolean {
    return this.active?.panel.fullscreen?.() === true;
  }

  handleKey(key: KeyEventData): boolean {
    const active = this.active;
    if (!active) return false;
    const result = active.panel.handleKey(key);
    if (result === false) return false;
    if (result === true || this.active !== active) return true;
    if (isCtrlC(key)) {
      const escapeResult = active.panel.handleKey(SYNTHETIC_ESCAPE);
      if (escapeResult === false) return false;
    }
    return true;
  }

  // The mounted panel is the top ENTRY, not the top name: a panel opened over one of
  // its own kind (a second error) is a different panel, and closing it uncovers the
  // first one again.
  private sync(): void {
    const stack = overlayStore.getState().openStack;
    const entry = stack[stack.length - 1];
    const top = entry !== undefined && isPortedOverlay(entry.name) ? entry : undefined;
    if (top === this.active?.entry) return;
    // A panel the app raised while someone types waits for the pause; one opened
    // from the prompt ended the typing first.
    if (top !== undefined && !mayTakeKeyboard(this.hasMountedPanel())) return;
    this.teardown();
    if (top !== undefined && this.ctx !== undefined) {
      const name: OverlayName = top.name;
      const props = top.props as OverlayOpenProps<typeof name> | undefined;
      const panel = createStringViewPanel(name, () => overlayStack.closeTop(), props);
      panel.mount?.(this.ctx);
      this.active = { entry: top, panel };
      this.ctx.pushFocus(this);
      this.focused = true;
    }
    this.ctx?.requestRender();
  }

  private teardown(): void {
    if (this.active) {
      this.active.panel.unmount?.();
      this.active = undefined;
    }
    if (this.focused) {
      this.ctx?.popFocus(this);
      this.focused = false;
    }
  }
}
