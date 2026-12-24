import {
  promptInputModeOf,
  stripBashPrefix,
  withPromptMode,
} from "@/engine/queue/turn/bash-input.ts";
import { getActivePasteStore } from "@/kernel/std/paste/registry.ts";
import {
  getPromptText,
  promptStore,
  setPromptBashMode,
  setPromptText,
} from "@/store/prompt/index.ts";
import { maybeTruncateBuffer } from "@/ui/input/paste/references.ts";
import type { PromptEdit } from "@/ui/input/prompt-edit-ops.ts";
import { PromptHistoryRun } from "@/ui/input/prompt-history-run.ts";
import { verticalStep } from "@/ui/input/prompt-text.js";
import { PromptUndoHistory } from "@/ui/input/prompt-undo.ts";
import type { VimBuffer } from "@/ui/input/vim/types.ts";

const DEFAULT_PROMPT_COLUMNS = 80;

interface DraftHooks {
  requestRender: () => void;
  /** A replaced draft retires whatever hint described the one before it. */
  onReplaced: () => void;
}

/**
 * The draft being typed: its text, caret, bash flag, undo steps and history run,
 * and every operation that changes them. The surface around it mounts, paints and
 * routes keys; it never reaches past this to the text.
 *
 * Five consumers already spoke to the prompt this way before the draft had a name
 * — the editor mode through `VimBuffer`, plus the mention picker, paste, voice and
 * history search, each holding an apply hook.
 */
export class PromptDraft implements VimBuffer {
  private text = getPromptText();
  private caretOffset = this.text.length;
  private columns = DEFAULT_PROMPT_COLUMNS;
  private bashMode = promptStore.getState().bashMode;
  private truncatedThisDraft = false;
  private readonly historyRun = new PromptHistoryRun(() => this.storedValue());
  private readonly undoHistory = new PromptUndoHistory();

  constructor(private readonly hooks: DraftHooks) {}

  getText(): string {
    return this.text;
  }

  getCaretOffset(): number {
    return this.caretOffset;
  }

  /** The width the last render measured; the row motions resolve against it. */
  getColumns(): number {
    return this.columns;
  }

  setColumns(width: number): void {
    this.columns = Math.max(1, width);
  }

  isBashMode(): boolean {
    return this.bashMode;
  }

  isEmpty(): boolean {
    return this.text.length === 0;
  }

  /** The run the frame draws its history position from. */
  history(): PromptHistoryRun {
    return this.historyRun;
  }

  /** What history stores: the text plus the mode it was typed in. */
  storedValue(): string {
    return withPromptMode(this.text, this.bashMode ? "bash" : "prompt");
  }

  remember(value: string): void {
    this.historyRun.remember(value);
  }

  leaveHistory(): void {
    this.historyRun.leave();
  }

  /** Places the caret and repaints; the editor mode drives every move through it. */
  moveTo(offset: number): void {
    this.caretOffset = Math.max(0, Math.min(offset, this.text.length));
    this.hooks.requestRender();
  }

  /** Lands a buffer edit; the modal editor and the mention picker land theirs the same way. */
  applyEdit(edit: PromptEdit | null): void {
    if (edit === null) return;
    this.setText(edit.text, edit.caret);
  }

  /**
   * A vertical arrow: a display row inside the draft, or a step into history. An
   * older entry lands with the caret at its end and a newer one at its start, so the
   * same arrow keeps walking the same way through multiline entries.
   */
  moveVertically(direction: "up" | "down"): void {
    const step = verticalStep(direction, this.text, this.caretOffset, this.columns);
    if (step.kind === "caret") {
      this.moveTo(step.offset);
      return;
    }
    const stored = this.storedValue();
    if (direction === "up") {
      const value = this.historyRun.previous(stored);
      if (value !== null) this.applyStoredValue(value);
      return;
    }
    const value = this.historyRun.next(stored);
    if (value === null) return;
    this.applyStoredValue(value);
    this.moveTo(0);
  }

  applyStoredValue(stored: string): void {
    this.setBashMode(promptInputModeOf(stored) === "bash");
    const text = stripBashPrefix(stored);
    this.setText(text, text.length);
  }

  /** Whether the caret sits on the draft's first display row, where Up has no row left. */
  isOnFirstRow(): boolean {
    return verticalStep("up", this.text, this.caretOffset, this.columns).kind !== "caret";
  }

  /**
   * Queued input taken back for editing lands above the draft, one line apart, and
   * the caret stays where it was in the draft, so nothing typed is lost or moved.
   */
  restoreQueuedAbove(queued: string): void {
    if (this.text.length === 0) {
      this.applyStoredValue(queued);
      return;
    }
    const draftCaret = this.caretOffset + (this.bashMode ? 1 : 0);
    const combined = `${queued}\n${this.storedValue()}`;
    this.setBashMode(promptInputModeOf(combined) === "bash");
    const text = stripBashPrefix(combined);
    this.setText(text, queued.length + 1 + draftCaret - (combined.length - text.length));
  }

  insert(data: string): void {
    if (data.length === 0) return;
    const next = this.text.slice(0, this.caretOffset) + data + this.text.slice(this.caretOffset);
    this.setText(next, this.caretOffset + data.length);
  }

  insertContinuedLine(): void {
    const start = this.caretOffset - 1;
    this.setText(
      this.text.slice(0, start) + "\n" + this.text.slice(this.caretOffset),
      this.caretOffset,
    );
  }

  setBashMode(bashMode: boolean): void {
    if (bashMode === this.bashMode) return;
    this.bashMode = bashMode;
    setPromptBashMode(bashMode);
    this.hooks.requestRender();
  }

  /** Leaving the surface drops bash mode here and in the store together. */
  releaseBashMode(): void {
    this.bashMode = false;
    if (promptStore.getState().bashMode) setPromptBashMode(false);
  }

  /** Rewinds the buffer one undo step, restoring both the text and the caret. */
  undoLastEdit(): void {
    const step = this.undoHistory.undo();
    if (step === null) return;
    this.setText(step.text, step.caret, { track: false });
  }

  /** A sent prompt is gone: undo rewinds the next draft, never the last one. */
  resetUndo(): void {
    this.undoHistory.reset();
  }

  setText(text: string, caret: number, options?: { readonly track?: boolean }): void {
    let nextText = text;
    let nextCaret = caret;
    if (nextText.length === 0) {
      this.truncatedThisDraft = false;
    } else if (!this.truncatedThisDraft) {
      const store = getActivePasteStore();
      const truncated = store ? maybeTruncateBuffer(nextText, store) : null;
      if (truncated !== null) {
        nextText = truncated;
        nextCaret = truncated.length;
        this.truncatedThisDraft = true;
      }
    }
    if (options?.track !== false && nextText !== this.text) {
      this.undoHistory.record({ text: this.text, caret: this.caretOffset });
    }
    this.hooks.onReplaced();
    this.text = nextText;
    this.caretOffset = Math.max(0, Math.min(nextCaret, nextText.length));
    setPromptText(nextText);
    this.hooks.requestRender();
  }

  /** Takes text pushed in from outside; answers whether anything moved. */
  syncFromStore(): boolean {
    const state = promptStore.getState();
    let changed = false;
    if (state.text !== this.text) {
      let nextText = state.text;
      if (nextText.length === 0) {
        this.truncatedThisDraft = false;
      } else if (!this.truncatedThisDraft) {
        const store = getActivePasteStore();
        const truncated = store ? maybeTruncateBuffer(nextText, store) : null;
        if (truncated !== null) {
          nextText = truncated;
          this.truncatedThisDraft = true;
          setPromptText(nextText);
        }
      }
      this.text = nextText;
      this.caretOffset = nextText.length;
      this.leaveHistory();
      // Text pushed in from outside replaces the draft, so its history goes with it.
      this.undoHistory.reset();
      changed = true;
    }
    if (state.bashMode !== this.bashMode) {
      this.bashMode = state.bashMode;
      changed = true;
    }
    return changed;
  }
}
