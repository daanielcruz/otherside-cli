import type { HeldItem } from "@/engine/folder-trust/held-content.ts";
import { createAutoClearDispatch } from "@/kernel/std/state/auto-clear-dispatch.ts";
import type { ExitChord } from "@/store/exit-hint/index.ts";
import { RENDER_CYCLE_INTERVAL_MS } from "@/terminal-runtime/host/timing.js";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { CaretPosition, StringViewContext } from "@/terminal-runtime/string-view/component.js";
import {
  EXIT_HINT_HOLD_MS,
  exitChordFor,
} from "@/terminal-runtime/string-view/host/string-view-host.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { EXIT_HINTS } from "@/ui/chrome/status/string-view-status-bar.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  panelRuleSegment,
  scrollBodyLines,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import { lookupKey } from "@/ui/keys/resolver.ts";
import {
  FOLDER_TRUST_WORDING,
  type FolderTrustSituation,
  heldWarnings,
} from "@/ui/panels/folder-trust/content.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/**
 * How the question was answered: trusted, refused with the No row, cancelled with
 * Esc (or closed from outside), or left with the exit key pressed twice.
 */
export type FolderTrustAnswer = "trust" | "refuse" | "cancel" | "quit";

export interface FolderTrustPanelProps {
  folder: string;
  situation: FolderTrustSituation;
  /** What the folder's own files carry that waits for its trust. */
  items: readonly HeldItem[];
  /** Called once with the answer. */
  onDone: (answer: FolderTrustAnswer) => void;
}

const INPUT_GUIDE = "Enter to confirm · Esc to cancel";
/** Two paint cycles: the frame a key changed is on screen before the session closes over it. */
const LAST_FRAME_PAINT_MS = RENDER_CYCLE_INTERVAL_MS * 2;
/** Per situation: the columns the frame's rule and its content sit in from each edge. */
const FRAME_INSET: Readonly<Record<FolderTrustSituation, { rule: number; content: number }>> = {
  start: { rule: 0, content: 1 },
  move: { rule: 2, content: 3 },
};

/**
 * The question asked before a folder's own configuration may take effect. No is
 * the row the cursor starts on. At start the exit key pressed twice leaves from
 * it, and a refusal keeps the question on screen, since the session ends with it.
 */
class FolderTrustPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private cursor = 0;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private pageRows = 1;
  private answered: FolderTrustAnswer | null = null;
  /** Rows of the frame last rendered. */
  private renderedRows = 0;
  /** The exit key that left the question, still named in its last frame. */
  private leavingChord: ExitChord | null = null;
  private readonly chordConfirmation = createAutoClearDispatch<ExitChord>({
    holdMs: EXIT_HINT_HOLD_MS,
  });

  constructor(
    private readonly close: () => void,
    private readonly props: FolderTrustPanelProps | undefined,
  ) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.chordConfirmation.clear();
    if (this.answered === null) {
      this.answered = "cancel";
      this.props?.onDone("cancel");
    }
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const props = this.props;
    if (props === undefined) return [];
    const situation = props.situation;
    const wording = FOLDER_TRUST_WORDING[situation];
    const inset = FRAME_INSET[situation];
    const columns = Math.max(1, Math.floor(width) - inset.content * 2);
    const indent = " ".repeat(inset.content);
    const block = (text: string, style: Parameters<typeof renderTextWithStyles>[1] = {}) =>
      wrapProse(text, columns).map((row) => indent + renderTextWithStyles(row, style));
    const warnings = heldWarnings(props.folder, props.items, situation);
    const warningRows = warnings.flatMap((warning) => {
      const headline = `${Glyph.warning} ${warning.text}`;
      if (situation === "move") {
        const line = warning.list === undefined ? headline : `${headline} ${warning.list}`;
        return block(line, { bold: true, color: Color.warning });
      }
      return [
        ...block(headline, { bold: true, color: Color.warning }),
        ...(warning.list === undefined ? [] : block(`  ${warning.list}`)),
      ];
    });
    const middleSections = [
      block(props.folder, { bold: true }),
      ...wording.paragraphs.map((paragraph) => block(paragraph)),
      ...(warnings.length === 0
        ? []
        : [[...warningRows, ...block(wording.warningsClose, { color: Color.muted })]]),
    ];
    const choiceSection = [wording.refuse, wording.accept].map(
      (label, index) => indent + this.optionLine(label, index),
    );
    const guideSection = block(this.inputGuide(), { color: Color.muted });
    const ruleWidth = Math.max(1, Math.floor(width) - inset.rule * 2);
    const top = [
      "",
      " ".repeat(inset.rule) +
        renderTextWithStyles(panelRuleSegment(ruleWidth), { color: Color.warning }),
      ...block(wording.title, { bold: true, color: Color.warning }),
    ];
    const middle = middleSections.flatMap((section) => ["", ...section]);
    const bottom = [
      "",
      ...choiceSection,
      "",
      ...guideSection,
      // At start nothing is drawn below the question; this row is where the shell resumes if it ends the session.
      ...(situation === "start" ? [""] : []),
    ];
    const full = [...top, ...middle, ...bottom];
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    if (full.length <= terminalRows) {
      this.scrollOffset = 0;
      this.maxScrollOffset = 0;
      this.pageRows = terminalRows;
      this.renderedRows = full.length;
      return full;
    }
    const middleContent = middle.slice(1);
    const compactTop = top.slice(1);
    const compactBottom = [
      ...choiceSection,
      ...guideSection,
      ...(situation === "start" ? [""] : []),
    ];
    const available = terminalRows - compactTop.length - compactBottom.length;
    if (available <= 0) {
      this.scrollOffset = 0;
      this.maxScrollOffset = 0;
      this.pageRows = 1;
      const minimal = [...compactTop, ...compactBottom].slice(-terminalRows);
      this.renderedRows = minimal.length;
      return minimal;
    }
    const scrolled = scrollBodyLines({
      lines: middleContent,
      offset: this.scrollOffset,
      budgetRows: available,
      indent: inset.content,
    });
    this.scrollOffset = scrolled.offset;
    this.maxScrollOffset = scrolled.maxOffset;
    this.pageRows = scrolled.pageSize;
    const fitted = [...compactTop, ...scrolled.lines, ...compactBottom];
    this.renderedRows = fitted.length;
    return fitted;
  }

  /**
   * At start the session can end on this frame, so the cursor waits at the start of
   * its last row: whichever row a key last redrew, the shell resumes below the question.
   */
  caret(): CaretPosition | null {
    if (this.situation() !== "start" || this.renderedRows === 0) return null;
    return { row: this.renderedRows - 1, column: 0 };
  }

  handleKey(key: KeyEventData): boolean | void {
    if (this.answered !== null) return true;
    const chord = this.situation() === "start" ? exitChordFor(key) : null;
    const armedChord = this.chordConfirmation.isArmed() ? this.chordConfirmation.pendingKey : null;
    this.chordConfirmation.clear();
    if (chord !== null) {
      this.pressChord(chord, armedChord);
      this.ctx?.requestRender();
      return true;
    }
    this.answerWith(key);
    this.ctx?.requestRender();
  }

  private situation(): FolderTrustSituation | undefined {
    return this.props?.situation;
  }

  private pressChord(chord: ExitChord, armedChord: ExitChord | null): void {
    if (chord === armedChord) {
      this.leavingChord = chord;
      this.answer("quit");
      return;
    }
    this.chordConfirmation.arm({ key: chord, onTimeout: () => this.ctx?.requestRender() });
  }

  private answerWith(key: KeyEventData): void {
    const nextScroll = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.pageRows,
      pageOnly: true,
    });
    if (nextScroll !== undefined) {
      this.scrollOffset = nextScroll;
      return;
    }
    if (key.name === "escape") {
      this.answer("cancel");
      return;
    }
    if (key.name === "return") {
      this.answer(this.cursor === 0 ? "refuse" : "trust");
      return;
    }
    const resolved = lookupKey({ key, contexts: ["select"] });
    if (resolved.kind !== "action") return;
    if (resolved.action === "select:next" || resolved.action === "select:previous") {
      this.cursor = 1 - this.cursor;
    }
  }

  private inputGuide(): string {
    const chord =
      this.leavingChord ??
      (this.chordConfirmation.isArmed() ? this.chordConfirmation.pendingKey : null);
    return chord === null ? INPUT_GUIDE : EXIT_HINTS[chord];
  }

  private optionLine(label: string, index: number): string {
    if (index !== this.cursor) return `  ${label}`;
    return renderTextWithStyles(`${Glyph.chevron}${label}`, { color: Color.highlight });
  }

  /**
   * A start answer other than trust ends the session with the question as its last
   * frame, so the answer is given once that frame has had its paint.
   */
  private answer(answer: FolderTrustAnswer): void {
    this.answered = answer;
    if (this.situation() === "start" && answer !== "trust") {
      this.ctx?.requestRender();
      setTimeout(() => this.props?.onDone(answer), LAST_FRAME_PAINT_MS);
      return;
    }
    this.props?.onDone(answer);
    this.close();
  }
}

export function createFolderTrustPanel(
  close: () => void,
  props?: FolderTrustPanelProps,
): StringViewPanel {
  return new FolderTrustPanel(close, props);
}
