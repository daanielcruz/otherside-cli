import {
  type BtwTurn,
  type BtwTurnRetry,
  clearBtwTurns,
  isRealBtwAnswer,
  listBtwTurns,
  subscribeBtwTurns,
} from "@/store/btw-store/index.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.ts";
import { cellClip } from "@/terminal-runtime/text/cell-clip.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { wrapText } from "@/terminal-runtime/text/plain-wrap.ts";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { spinnerFrame } from "@/ui/chrome/progress/index.ts";
import { FALLBACK_TERMINAL_ROWS } from "@/ui/chrome/string-view-panel.ts";
import { writeTextToClipboard } from "@/ui/input/paste/clipboard.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";
import { renderMarkdownLines } from "@/ui/transcript/markdown/string-view-markdown.ts";

/** Rows the surface spends above the response window (history renders on top of these). */
const HEADER_ROWS = 5;
/** Rows reserved beneath the response window (hints + breathing room). */
const FOOTER_ROWS = 6;
const MIN_RESPONSE_ROWS = 5;
const SCROLL_STEP = 3;
const VISIBLE_HISTORY_LIMIT = 5;
const SPINNER_TICK_MS = 80;
const COPIED_FEEDBACK_MS = 2_000;
const CONTENT_PAD = "  ";
const RESPONSE_INDENT = "    ";

export interface BtwPanelProps {
  /** Spawns a fork carrying the answered turn; returns the transcript feedback line. */
  forkAnswer: (question: string, response: string) => string | null;
  /** Aborts the in-flight answer when the surface closes mid-question. */
  abortPending: () => void;
}

interface RenderedResponse {
  lines: string[];
  overflow: boolean;
}

interface HintState {
  turn: BtwTurn;
  isLive: boolean;
  hasEarlierHistory: boolean;
  overflow: boolean;
}

function summarize(text: string, maxWidth: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return stringWidth(flat) <= maxWidth ? flat : cellClip(flat, Math.max(1, maxWidth - 1)) + "…";
}

function retryLabel(retry: BtwTurnRetry): string {
  const reason = retry.reason.toLowerCase();
  if (reason.includes("rate")) return "Rate limited";
  if (reason.includes("overload") || reason.includes("quota")) return "API overloaded";
  if (reason.includes("auth") || reason.includes("401") || reason.includes("403")) {
    return "Authentication failed";
  }
  return "API error";
}

/**
 * The side-question surface: shows a spinner while the one-shot answer resolves,
 * then renders the completed Markdown response in a scrollable window beneath the
 * question line while the main conversation keeps running untouched. Prior real
 * answered exchanges stack above as dim one-liners (capped, with an elision
 * counter) and can be browsed up to 5 back with Shift+←/→, [/], or Tab/Shift+Tab;
 * `c` copies the viewed answer, `f` forks the conversation carrying the live real
 * answer, `x` clears earlier history, and any dismiss key closes — history stays
 * scoped to the active session.
 */
class BtwPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private unsubscribe: (() => void) | undefined;
  private spinnerTimer: ReturnType<typeof setInterval> | undefined;
  private copyTimer: ReturnType<typeof setTimeout> | undefined;
  private copied = false;
  private unmounted = false;
  private scrollOffset = 0;
  private forking = false;
  private lastCurrentId: string | undefined;
  /** Offset back from the latest turn while Shift+←/→, [/], or Tab walks history; 0 views the latest. */
  private viewBack = 0;

  constructor(
    private readonly close: () => void,
    private readonly props: BtwPanelProps | undefined,
  ) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.unmounted = false;
    this.lastCurrentId = this.currentTurn()?.id;
    this.unsubscribe = subscribeBtwTurns(() => {
      const currentId = this.currentTurn()?.id;
      if (currentId !== this.lastCurrentId) {
        this.lastCurrentId = currentId;
        this.viewBack = 0;
        this.scrollOffset = 0;
        this.clearCopiedFeedback();
      } else {
        const maxBack = this.maxViewBack(this.browsableTurns());
        if (this.viewBack > maxBack) this.viewBack = maxBack;
      }
      this.syncSpinner();
      this.ctx?.requestRender();
    });
    this.syncSpinner();
    ctx.requestRender();
  }

  unmount(): void {
    this.unmounted = true;
    this.stopSpinner();
    this.clearCopiedFeedback();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.ctx = undefined;
  }

  private currentTurn(): BtwTurn | undefined {
    return listBtwTurns().at(-1);
  }

  private browsableTurns(): BtwTurn[] {
    const turns = listBtwTurns();
    const current = turns.at(-1);
    if (current === undefined) return [];
    const earlier = turns.slice(0, -1).filter(isRealBtwAnswer).slice(-VISIBLE_HISTORY_LIMIT);
    return [...earlier, current];
  }

  private maxViewBack(browsable: readonly BtwTurn[]): number {
    return Math.max(0, browsable.length - 1);
  }

  private clampedViewBack(browsable: readonly BtwTurn[]): number {
    return Math.min(this.viewBack, this.maxViewBack(browsable));
  }

  private viewedTurn(browsable: readonly BtwTurn[]): BtwTurn | undefined {
    const back = this.clampedViewBack(browsable);
    return browsable[browsable.length - 1 - back];
  }

  private syncSpinner(): void {
    const pending = this.currentTurn()?.status === "pending";
    if (pending && this.spinnerTimer === undefined) {
      this.spinnerTimer = setInterval(() => this.ctx?.requestRender(), SPINNER_TICK_MS);
    } else if (!pending) {
      this.stopSpinner();
    }
  }

  private stopSpinner(): void {
    if (this.spinnerTimer !== undefined) {
      clearInterval(this.spinnerTimer);
      this.spinnerTimer = undefined;
    }
  }

  private showCopiedFeedback(): void {
    this.clearCopiedFeedback();
    this.copied = true;
    this.ctx?.requestRender();
    this.copyTimer = setTimeout(() => {
      this.copyTimer = undefined;
      if (this.unmounted) return;
      this.copied = false;
      this.ctx?.requestRender();
    }, COPIED_FEEDBACK_MS);
  }

  private clearCopiedFeedback(): void {
    if (this.copyTimer !== undefined) {
      clearTimeout(this.copyTimer);
      this.copyTimer = undefined;
    }
    this.copied = false;
  }

  private moveViewBack(nextBack: number): void {
    if (nextBack === this.viewBack) return;
    this.viewBack = nextBack;
    this.scrollOffset = 0;
    this.clearCopiedFeedback();
    this.ctx?.requestRender();
  }

  private responseBudget(historyRows: number): number {
    const rows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    return Math.max(MIN_RESPONSE_ROWS, rows - HEADER_ROWS - FOOTER_ROWS - historyRows);
  }

  handleKey(key: KeyEventData): void {
    if (this.forking) return;
    const current = this.currentTurn();
    const browsable = this.browsableTurns();
    const maxBack = this.maxViewBack(browsable);
    const effectiveBack = this.clampedViewBack(browsable);
    const viewed = this.viewedTurn(browsable);

    // Close keys always dismiss the overlay (and abort any in-flight question).
    // Session-exit chords leave too: this overlay must never hold them.
    const panelAction = panelKey(key);
    const dismiss =
      panelAction === "close" ||
      panelAction === "confirm" ||
      panelAction === "toggle" ||
      (key.ctrl && (key.name === "c" || key.name === "d"));
    if (dismiss) {
      if (current?.status === "pending") this.props?.abortPending();
      this.close();
      return;
    }

    const plainKey = !key.ctrl && !key.meta;
    if (plainKey && key.sequence === "x" && maxBack > 0) {
      clearBtwTurns(true);
      this.viewBack = 0;
      this.scrollOffset = 0;
      this.clearCopiedFeedback();
      this.ctx?.requestRender();
      return;
    }

    const realAnswer = viewed !== undefined && isRealBtwAnswer(viewed);
    if (plainKey && key.sequence === "c" && realAnswer && viewed.response !== null) {
      const turnId = viewed.id;
      const text = viewed.response;
      void writeTextToClipboard(text).then((ok) => {
        if (!ok || this.unmounted || this.viewedTurn(this.browsableTurns())?.id !== turnId) return;
        this.showCopiedFeedback();
      });
      return;
    }

    const isLiveRealAnswer = effectiveBack === 0 && realAnswer;
    if (plainKey && key.sequence === "f" && isLiveRealAnswer && viewed.response !== null) {
      const feedback = this.props?.forkAnswer(viewed.question, viewed.response);
      if (feedback !== null && feedback !== undefined) {
        this.forking = true;
        recordPanelCommitRef.current("btw", feedback);
        this.close();
      }
      return;
    }

    if (maxBack > 0) {
      const stepOlder = (key.shift && key.name === "left") || (plainKey && key.sequence === "[");
      if (stepOlder) {
        this.moveViewBack(Math.min(maxBack, effectiveBack + 1));
        return;
      }
      const stepNewer = (key.shift && key.name === "right") || (plainKey && key.sequence === "]");
      if (stepNewer) {
        this.moveViewBack(Math.max(0, effectiveBack - 1));
        return;
      }
      if (plainKey && key.name === "tab") {
        const count = maxBack + 1;
        const nextBack = key.shift
          ? (effectiveBack - 1 + count) % count
          : (effectiveBack + 1) % count;
        this.moveViewBack(nextBack);
        return;
      }
    }

    if (key.name === "up" || (key.ctrl && key.name === "p")) {
      this.scrollOffset = Math.max(0, this.scrollOffset - SCROLL_STEP);
      this.ctx?.requestRender();
      return;
    }
    if (key.name === "down" || (key.ctrl && key.name === "n")) {
      this.scrollOffset += SCROLL_STEP;
      this.ctx?.requestRender();
    }
  }

  render(width: number): string[] {
    const turns = listBtwTurns();
    const browsable = this.browsableTurns();
    const effectiveBack = this.clampedViewBack(browsable);
    const turn = this.viewedTurn(browsable);
    if (turn === undefined) return [];
    const summaryWidth = Math.max(20, width - 7);
    const history = turns.filter((t) => t !== turn && isRealBtwAnswer(t));
    const visibleHistory = history.slice(-VISIBLE_HISTORY_LIMIT);
    const elided = history.length - visibleHistory.length;

    const lines: string[] = [""];
    if (elided > 0) {
      lines.push(CONTENT_PAD + renderTextWithStyles(`(+${elided} earlier /btw)`, { dim: true }));
    }
    for (const entry of visibleHistory) {
      lines.push(
        CONTENT_PAD +
          renderTextWithStyles(`/btw ${summarize(entry.question, summaryWidth)}`, { dim: true }),
      );
    }
    lines.push(
      CONTENT_PAD +
        renderTextWithStyles("/btw ", { color: Color.warning, bold: true }) +
        renderTextWithStyles(summarize(turn.question, summaryWidth), { dim: true }),
    );
    lines.push("");

    const historyRows = visibleHistory.length + (elided > 0 ? 1 : 0);
    const budget = this.responseBudget(historyRows);
    const rendered = this.renderResponse(turn, width, budget);
    for (const line of rendered.lines) lines.push(line);

    lines.push("");
    lines.push(
      CONTENT_PAD +
        this.hintLine({
          turn,
          isLive: effectiveBack === 0,
          hasEarlierHistory: this.maxViewBack(browsable) > 0,
          overflow: rendered.overflow,
        }),
    );
    return lines.map((line) => cellClip(line, width));
  }

  private renderResponse(turn: BtwTurn, width: number, budget: number): RenderedResponse {
    const contentWidth = Math.max(10, width - RESPONSE_INDENT.length - 2);
    if (turn.status === "error" || turn.status === "cancelled") {
      const message = turn.error ?? "(cancelled)";
      const wrapped = wrapText(message, contentWidth).map(
        (l) => RESPONSE_INDENT + renderTextWithStyles(l, { color: Color.error }),
      );
      return this.sliceResponse(wrapped, budget);
    }
    if (turn.response !== null) {
      const markdownRows = renderMarkdownLines(turn.response, contentWidth);
      const formatted =
        markdownRows.length > 0
          ? markdownRows.map((l) => (l.length > 0 ? RESPONSE_INDENT + l : ""))
          : [RESPONSE_INDENT + renderTextWithStyles(turn.response, { color: Color.text })];
      return this.sliceResponse(formatted, budget);
    }
    return { lines: [RESPONSE_INDENT + this.pendingLine(turn)], overflow: false };
  }

  private sliceResponse(rows: string[], budget: number): RenderedResponse {
    const overflow = rows.length > budget;
    const maxOffset = Math.max(0, rows.length - budget);
    if (this.scrollOffset > maxOffset) this.scrollOffset = maxOffset;
    return {
      lines: rows.slice(this.scrollOffset, this.scrollOffset + budget),
      overflow,
    };
  }

  private pendingLine(turn: BtwTurn): string {
    const now = Date.now();
    const spinner = renderTextWithStyles(spinnerFrame(now), { color: Color.warning });
    if (turn.retry === undefined) {
      return `${spinner} ${renderTextWithStyles("Answering…", { color: Color.warning })}`;
    }
    const seconds = Math.max(0, Math.ceil((turn.retry.retryAt - now) / 1000));
    return (
      `${spinner} ${renderTextWithStyles(retryLabel(turn.retry), { color: Color.warning })}` +
      renderTextWithStyles(
        ` · retrying in ${seconds}s · attempt ${turn.retry.attempt}/${turn.retry.maxAttempts}`,
        { dim: true },
      )
    );
  }

  private hintLine({ turn, isLive, hasEarlierHistory, overflow }: HintState): string {
    if (this.forking) return renderTextWithStyles("Forking…", { dim: true });
    if (this.copied) return renderTextWithStyles("Copied to clipboard", { color: Color.success });
    const hints: string[] = [];
    if (overflow) hints.push("↑/↓ to scroll");
    if (hasEarlierHistory) hints.push("Shift+←/→ or [/] to switch");
    const realAnswer = isRealBtwAnswer(turn);
    if (realAnswer) hints.push("c to copy");
    if (isLive && realAnswer) hints.push("f to fork");
    if (hasEarlierHistory) hints.push("x to clear history");
    hints.push("Esc to close");
    return renderTextWithStyles(hints.join(" · "), { dim: true });
  }
}

export function createBtwPanel(close: () => void, props?: BtwPanelProps): StringViewPanel {
  return new BtwPanel(close, props);
}
