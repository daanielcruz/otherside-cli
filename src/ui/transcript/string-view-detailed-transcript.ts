import {
  isAwaitingDecision,
  subscribeAwaitingDecision,
} from "@/kernel/channels/awaiting-decision.ts";
import { appStore, dispatch } from "@/store/app-store/index.ts";
import { voiceConversationStore } from "@/store/voice-conversation/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type {
  ScrollbackBatch,
  StringComponent,
  StringViewContext,
} from "@/terminal-runtime/string-view/component.js";
import type { StringFocusTarget } from "@/terminal-runtime/string-view/focus.js";
import { cellClip } from "@/terminal-runtime/text/cell-clip.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { panelDividerLine, titledDividerLine } from "@/ui/chrome/string-view-panel.ts";
import { Color } from "@/ui/theme/theme.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import {
  DETAILED_TRANSCRIPT_MESSAGES,
  selectDetailedTranscriptEntries,
} from "@/ui/transcript/presentation.ts";
import { SettledScrollbackArchive } from "@/ui/transcript/scrollback-archive.ts";
import { settledEntriesOf, settledEntriesOfEnded } from "@/ui/transcript/settled-boundary.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";
import { transcriptInputAction } from "@/ui/transcript/string-view-transcript-input.ts";

const FOOTER_PAD_X = 2;
/** Closes the footer at the right edge, its trailing space included. */
const VERBOSE_LABEL = "verbose ";

export function detailedTranscriptFooterText(showAll: boolean): string {
  return `Showing detailed transcript · ctrl+o to toggle · ctrl+e to ${showAll ? "collapse" : "show all"}`;
}

/** The document the detailed view reads: whichever conversation is on screen. */
export interface DetailedEntriesSource {
  currentEntries(): readonly SettledEntry[];
  /** Whether the conversation can still add calls or restamp its latest results. */
  isGrowing(): boolean;
}

/**
 * The detailed transcript as a document of its own: its rows go to native scrollback,
 * where the terminal scrolls and searches them, and only the footer and any entry still
 * in flight stay live. It holds the entries that existed when it opened, so a turn that
 * keeps running underneath adds nothing to it.
 */
export class StringViewDetailedTranscript implements StringComponent, StringFocusTarget {
  private context: StringViewContext | undefined;
  private readonly unsubs: (() => void)[] = [];
  private focused = false;
  private active = false;
  private showAll = false;
  private openedCount = 0;
  private entries: readonly SettledEntry[] = [];
  private hiddenCount = 0;
  private readonly archive = new SettledScrollbackArchive();

  constructor(private readonly source: DetailedEntriesSource) {}

  mount(ctx: StringViewContext): void {
    this.unmount();
    this.context = ctx;
    this.syncFromStore();
    this.unsubs.push(
      appStore.subscribe(() => this.syncFromStore()),
      subscribeAwaitingDecision(() => {
        if (this.active) this.context?.requestRender();
      }),
    );
  }

  unmount(): void {
    for (const unsub of this.unsubs.splice(0)) unsub();
    this.releaseFocus();
    this.context = undefined;
    this.active = false;
    this.showAll = false;
    this.archive.reset();
  }

  isActive(): boolean {
    return this.active;
  }

  /** The live frame: entries still in flight, then the footer. */
  render(width: number): string[] {
    if (!this.active) return [];
    this.syncEntries();
    const settled = this.archive.settledEntries();
    // The reader takes every key, so a running tool's own shortcuts would mislead here.
    const inFlight = this.entries
      .slice(settled.length)
      .map((entry) =>
        entry.kind === "tool" ? { ...entry, data: { ...entry.data, readOnly: true } } : entry,
      );
    return [
      ...renderSettledEntries(width, inFlight, "detailed", settled),
      ...renderSettledEntries(
        width,
        voiceConversationStore.getState().forming.map((line) => ({
          kind: "voice_line",
          speaker: line.speaker === "user" ? "User" : voiceConversationStore.getState().provider,
          text: line.text,
        })),
        "detailed",
      ),
      ...this.footerRows(width),
    ];
  }

  takeScrollbackBatch(width: number): ScrollbackBatch {
    if (!this.active) return { mode: "idle" };
    this.syncEntries();
    const batch = this.archive.takeBatch(width, "detailed");
    return batch.mode === "reflow"
      ? { mode: "reflow", rows: [...this.headingRows(width), ...batch.rows] }
      : batch;
  }

  snapshotScrollback(width: number): readonly string[] {
    if (!this.active) return [];
    this.syncEntries();
    return [...this.headingRows(width), ...this.archive.snapshot(width, "detailed")];
  }

  handleKey(key: KeyEventData): boolean {
    if (!this.active) return false;
    const action = transcriptInputAction(key, "detailed");
    if (action === "toggle-screen") {
      dispatch({ type: "view/toggleTranscriptScreen" });
    } else if (action === "toggle-all") {
      dispatch({ type: "view/toggleAllTranscriptMessages" });
    } else if (action === "exit") {
      dispatch({ type: "view/exitTranscriptScreen" });
    }
    // The reader owns the keyboard while it is open; nothing reaches the prompt.
    return true;
  }

  /** Re-reads the opened entries, so a tool running among them still settles in place. */
  private syncEntries(): void {
    const current = this.source.currentEntries();
    if (voiceConversationStore.getState().active) this.openedCount = current.length;
    const opened = current.slice(0, this.openedCount);
    this.entries = selectDetailedTranscriptEntries(opened, this.showAll);
    this.hiddenCount = Math.max(0, opened.length - DETAILED_TRANSCRIPT_MESSAGES);
    this.archive.setSettled(
      this.source.isGrowing()
        ? settledEntriesOf(this.entries)
        : settledEntriesOfEnded(this.entries),
    );
  }

  /** The divider that says how many earlier entries the cap leaves out or brings back. */
  private headingRows(width: number): string[] {
    if (this.hiddenCount === 0) return [];
    const title =
      renderTextWithStyles(`ctrl+e to ${this.showAll ? "hide" : "show"} `, { color: Color.muted }) +
      renderTextWithStyles(String(this.hiddenCount), { color: Color.muted, bold: true }) +
      renderTextWithStyles(" previous messages", { color: Color.muted });
    return [titledDividerLine(title, width)];
  }

  private footerRows(width: number): string[] {
    const waiting = isAwaitingDecision()
      ? renderTextWithStyles("dialog waiting", { color: Color.highlight }) +
        renderTextWithStyles(" · ", { color: Color.muted })
      : "";
    const hints =
      waiting +
      renderTextWithStyles(detailedTranscriptFooterText(this.showAll), { color: Color.muted });
    const room = Math.max(0, width - FOOTER_PAD_X);
    const hintsWidth = stringWidth(hints);
    const labelWidth = stringWidth(VERBOSE_LABEL);
    // A row too narrow for both takes the overflow from each in proportion to its width.
    const overflow = Math.max(0, hintsWidth + labelWidth - room);
    const hintsRoom = Math.floor(hintsWidth - (overflow * hintsWidth) / (hintsWidth + labelWidth));
    const text = cellClip(hints, hintsRoom);
    const labelRoom = Math.min(labelWidth, room - stringWidth(text));
    return [
      "",
      panelDividerLine(width),
      " ".repeat(FOOTER_PAD_X) +
        text +
        " ".repeat(Math.max(0, room - stringWidth(text) - labelRoom)) +
        renderTextWithStyles(VERBOSE_LABEL.slice(0, Math.max(0, labelRoom)), {
          color: Color.muted,
        }),
      // The footer keeps a blank row under it rather than sitting on the screen's last line.
      "",
    ];
  }

  private syncFromStore(): void {
    const view = appStore.getState().view;
    const active = view.transcriptScreen === "detailed";
    const showAll = active && view.showAllTranscriptMessages;
    const opening = active && !this.active;
    const changed = active !== this.active || showAll !== this.showAll;
    if (opening) this.openedCount = this.source.currentEntries().length;
    // Every screen change re-frames the document: the next paint rebuilds it whole.
    if (changed) this.archive.reset();
    this.active = active;
    this.showAll = showAll;
    if (active && !this.focused) {
      this.context?.pushFocus(this);
      this.focused = true;
    } else if (!active) {
      this.releaseFocus();
    }
    if (changed) this.context?.requestRender();
  }

  private releaseFocus(): void {
    if (!this.focused) return;
    this.context?.popFocus(this);
    this.focused = false;
  }
}
