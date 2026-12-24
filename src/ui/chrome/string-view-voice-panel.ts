import { voiceConversationStore } from "@/store/voice-conversation/index.ts";
import type {
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import { FALLBACK_TERMINAL_ROWS } from "@/ui/chrome/string-view-panel.ts";
import { turnDetailShowing } from "@/ui/chrome/string-view-progress.ts";
import { voiceTalkCard } from "@/ui/chrome/voice-talk.ts";

/** A call's card standing on its own above the prompt, for a width and terminal height. */
export function standaloneTalkRows(width: number, terminalRows: number): string[] {
  const card = voiceTalkCard(voiceConversationStore.getState(), width, terminalRows, "alone");
  // Nothing else holds the slot then, so the card carries its own blank above and below.
  return card.length === 0 ? [] : ["", ...card, ""];
}

/**
 * A running call's talk while no turn's progress rows carry it: under a working turn the
 * talk takes the tip's place there instead.
 */
export class StringViewVoicePanel implements StringComponent {
  private ctx: StringViewContext | undefined;
  private unsub: (() => void) | undefined;

  mount(ctx: StringViewContext): void {
    this.unmount();
    this.ctx = ctx;
    this.unsub = voiceConversationStore.subscribe(ctx.requestRender);
  }

  unmount(): void {
    this.unsub?.();
    this.unsub = undefined;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    if (turnDetailShowing()) return [];
    return standaloneTalkRows(width, this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS);
  }
}
