import { createAutoClearDispatch } from "@/kernel/std/state/auto-clear-dispatch.ts";
import type { ExitChord } from "@/store/exit-hint/index.ts";
import { overlayStack } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { EXIT_HINT_HOLD_MS } from "@/terminal-runtime/string-view/host/string-view-host.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import { EXIT_HINTS } from "@/ui/chrome/status/string-view-status-bar.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  panelContentWidth,
  renderFooterPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import { type ExitItem, exitBackgroundItems, type ShellNaming } from "@/ui/panels/exit/items.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

export type ExitChoice = "exit" | "stay";

/** What the exit confirmation opens with, and how it answers. */
export interface ExitPanelProps {
  items: readonly ExitItem[];
  /** Called once: leave, or stay with the session as it was. */
  onDone: (choice: ExitChoice) => void;
}

const TITLE = "Background work is running";
const SUBTITLE = "The following will stop when you exit:";
const INPUT_GUIDE = "Enter to confirm · Esc to cancel";
const OPTIONS: readonly { label: string; choice: ExitChoice }[] = [
  { label: "Exit and stop tasks", choice: "exit" },
  { label: "Stay", choice: "stay" },
];
/** Body rows that are not items: the subtitle, three blank rows, the options and the guide. */
const FIXED_BODY_ROWS = 5 + OPTIONS.length;

function exitChordFor(key: KeyEventData): ExitChord | null {
  if (!key.ctrl) return null;
  if (key.name === "c") return "ctrl-c";
  if (key.name === "d") return "ctrl-d";
  return null;
}

function overflowHint(hidden: number): string {
  return `… +${hidden} ${hidden === 1 ? "item" : "items"}`;
}

/**
 * Asks before leaving stops background work. Exit is the default row; Stay and Esc
 * hand the session back untouched. Ctrl+C or Ctrl+D pressed twice leaves from
 * here too, so the question never stands between the user and quitting.
 */
class ExitPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private cursor = 0;
  private settled = false;
  private readonly chordConfirmation = createAutoClearDispatch<ExitChord>({
    holdMs: EXIT_HINT_HOLD_MS,
  });

  constructor(
    private readonly close: () => void,
    private readonly props: ExitPanelProps | undefined,
  ) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.chordConfirmation.clear();
    // A panel closed from outside answers Stay, so a waiting /exit never hangs on it.
    this.settle("stay");
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const items = this.props?.items ?? [];
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const frame: FooterPanelSpec = {
      title: TITLE,
      flushTop: true,
      maxRows: terminalRows,
      body: [],
    };
    const budget = footerPanelBodyBudget(frame, terminalRows, width);
    const optionLines = OPTIONS.map((option, index) => this.optionLine(option.label, index));
    const guideLine = renderTextWithStyles(this.inputGuide(), { color: Color.muted });
    const room = budget - FIXED_BODY_ROWS;
    if (room >= 0) {
      const visibleCount = items.length <= room ? items.length : Math.max(0, room - 1);
      const body = [
        renderTextWithStyles(SUBTITLE, { color: Color.muted }),
        "",
        ...items.slice(0, visibleCount).map(itemLine),
        ...(items.length > visibleCount
          ? [
              renderTextWithStyles(overflowHint(items.length - visibleCount), {
                color: Color.muted,
              }),
            ]
          : []),
        "",
        ...optionLines,
        "",
        guideLine,
      ];
      return renderFooterPanel({ ...frame, body }, width);
    }
    // Tight terminal: drop spacers first and shrink the item list so choices stay visible.
    const fittedOptions = windowedListBody({
      items: optionLines,
      cursor: this.cursor,
      budgetRows: Math.min(optionLines.length, budget),
      renderItem: (row) => [row],
      maxWidth: panelContentWidth(width),
    }).lines;
    const compactBody: string[] = [];
    const availableForHeader = Math.max(0, budget - fittedOptions.length - 1);
    if (availableForHeader >= 1 && items.length > 0) {
      compactBody.push(renderTextWithStyles(overflowHint(items.length), { color: Color.muted }));
    }
    compactBody.push(...fittedOptions);
    if (compactBody.length < budget) compactBody.push(guideLine);
    return renderFooterPanel({ ...frame, body: compactBody }, width);
  }

  handleKey(key: KeyEventData): boolean | void {
    const chord = exitChordFor(key);
    const armedChord = this.chordConfirmation.isArmed() ? this.chordConfirmation.pendingKey : null;
    this.chordConfirmation.clear();
    if (chord !== null) {
      this.pressChord(chord, armedChord);
      this.ctx?.requestRender();
      return true;
    }
    if (key.name === "escape") this.choose("stay");
    else this.selectWith(key);
    this.ctx?.requestRender();
  }

  private pressChord(chord: ExitChord, armedChord: ExitChord | null): void {
    if (chord === armedChord) {
      this.choose("exit");
      return;
    }
    this.chordConfirmation.arm({ key: chord, onTimeout: () => this.ctx?.requestRender() });
  }

  private selectWith(key: KeyEventData): void {
    const moved = listSelectKey(key, { cursor: this.cursor, count: OPTIONS.length });
    if (moved) this.cursor = moved.cursor;
    if (key.name === "return" || moved?.activate) {
      this.choose(OPTIONS[this.cursor]?.choice ?? "stay");
    }
  }

  private inputGuide(): string {
    const armedChord = this.chordConfirmation.pendingKey;
    return this.chordConfirmation.isArmed() && armedChord !== null
      ? EXIT_HINTS[armedChord]
      : INPUT_GUIDE;
  }

  private optionLine(label: string, index: number): string {
    const selected = index === this.cursor;
    const marker = renderTextWithStyles(selected ? Glyph.chevron : "  ", {
      color: selected ? Color.panelAccent : Color.muted,
    });
    return (
      marker +
      renderTextWithStyles(`${index + 1}. ${label}`, {
        color: selected ? Color.panelAccent : Color.text,
      })
    );
  }

  private choose(choice: ExitChoice): void {
    this.settle(choice);
    this.close();
  }

  private settle(choice: ExitChoice): void {
    if (this.settled) return;
    this.settled = true;
    this.props?.onDone(choice);
  }
}

function itemLine(item: ExitItem): string {
  const label = renderTextWithStyles(item.label, { bold: true });
  if (item.detail === "") return label;
  return label + renderTextWithStyles(` · ${item.detail}`, { color: Color.muted });
}

export function createExitPanel(close: () => void, props?: ExitPanelProps): StringViewPanel {
  return new ExitPanel(close, props);
}

/**
 * Whether leaving may go ahead. With no background work it may at once; otherwise
 * the exit panel asks, and this settles with the answer.
 */
export function confirmExit(shellNaming: ShellNaming): Promise<boolean> {
  const items = exitBackgroundItems(shellNaming);
  if (items.length === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const props: ExitPanelProps = { items, onDone: (choice) => resolve(choice === "exit") };
    overlayStack.open("exit", props);
  });
}
