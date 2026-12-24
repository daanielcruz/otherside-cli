import { setEffortFeedback, ultracodeFeedback } from "@/commands/handlers/effort.ts";
import { isWorkflowEnabled } from "@/engine/background/workflows/runtime/gate.ts";
import { EFFORT_MAX_WARNING, effortLevelsForModel } from "@/engine/model/catalog.ts";
import { loadConfigSync, updateConfig } from "@/kernel/config/config.ts";
import type { EffortLevel } from "@/kernel/std/types/effort.ts";
import { applyBrokerEvent } from "@/store/subscribers/broker.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  footerPanelScrollState,
  panelContentWidth,
  renderFooterPanel,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { effortColor } from "@/ui/theme/effort-color.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

const LABEL_GAPS = [5, 5, 5, 6];
const MODE_WIDTH = 14;
const MODE_GAP = 6;
const MODE_DESCRIPTION = "Ultracode: dynamic workflows on every task";
const HINT = "←/→ to adjust · Enter to confirm · s for this session only · Esc to cancel";

class EffortPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private readonly levels: EffortLevel[];
  private readonly ultracodeAvailable: boolean;
  private ultracode: boolean;
  private idx: number;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private scrollPageSize = 1;

  constructor(private readonly close: () => void) {
    const state = readStringViewBrokerState();
    this.ultracodeAvailable = isWorkflowEnabled(loadConfigSync());
    this.ultracode = state.ultracode === true;
    this.levels = effortLevelsForModel({ provider: state.provider, model: state.model });
    this.idx = Math.max(0, state.effort ? this.levels.indexOf(state.effort) : 0);
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const contentWidth = panelContentWidth(width);
    const layout = sliderLayout(this.levels);
    const horizontal =
      this.levels.length > 0 &&
      this.ultracodeAvailable &&
      contentWidth >= layout.width + MODE_GAP + MODE_WIDTH;
    const groupWidth = layout.width + (horizontal ? MODE_GAP + MODE_WIDTH : 0);
    const sliderInset = Math.max(2, Math.ceil((width - groupWidth) / 2));
    const indent = " ".repeat(sliderInset);
    const mode = `Ultracode  ${this.ultracode ? "on" : "off"}`;
    const body: string[] = [];

    if (this.levels.length > 0) {
      body.push(`${indent}Faster${" ".repeat(Math.max(1, layout.width - 13))}Smarter`);
      const marker = layout.positions[this.idx] ?? 0;
      const track = Array.from({ length: layout.width }, (_, col) =>
        col === marker ? "▲" : Glyph.boxHLine,
      ).join("");
      const modeGap = " ".repeat(MODE_GAP);
      body.push(`${indent}${track}${horizontal ? modeGap + mode : ""}`);
      body.push(
        `${indent}${labelLine(this.levels, this.idx)}${horizontal ? modeGap + muted("Tab to toggle") : ""}`,
      );
      body.push(this.ultracode ? indent + muted(MODE_DESCRIPTION) : "");
      if (this.levels[this.idx] === "max") {
        const warning = wrapProse(EFFORT_MAX_WARNING, contentWidth).map((line) => line.trimEnd());
        const warningWidth = Math.max(...warning.map((line) => stringWidth(line)));
        const warningIndent = " ".repeat(Math.max(2, Math.ceil((width - warningWidth) / 2)));
        for (const line of warning) body.push(warningIndent + muted(line));
      }
    }

    if (this.ultracodeAvailable && !horizontal) {
      if (this.levels.length > 0) body.push("");
      const modeIndent = " ".repeat(Math.max(2, Math.floor((width - MODE_WIDTH) / 2)));
      body.push(modeIndent + mode, modeIndent + muted("Tab to toggle"));
      if (this.levels.length === 0 && this.ultracode) {
        body.push(
          " ".repeat(Math.max(2, Math.floor((width - MODE_DESCRIPTION.length) / 2))) +
            muted(MODE_DESCRIPTION),
        );
      }
    }
    if (this.levels.length === 0 && !this.ultracodeAvailable) {
      body.push(`  ${muted("no effort controls for this provider")}`);
    }
    body.push("");
    for (const line of wrapProse(HINT, contentWidth)) body.push(`  ${muted(line)}`);

    const maxRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const spec: FooterPanelSpec = {
      command: "/effort",
      title: "Effort",
      bodyPaddingX: 0,
      maxRows,
      scrollOffset: this.scrollOffset,
      body,
    };
    const budget = footerPanelBodyBudget(spec, maxRows, width);
    if (body.length > budget && this.levels.length > 0) {
      // Keep the slider track and current level visible on short terminals.
      const trackLine = body[1]!;
      const levelLine = body[2]!;
      spec.body =
        budget === 1
          ? [levelLine]
          : budget <= 3
            ? [trackLine, levelLine]
            : [trackLine, levelLine, ...body.slice(3)];
    }
    const scroll = footerPanelScrollState(spec, width);
    this.scrollOffset = scroll.offset;
    this.maxScrollOffset = scroll.maxOffset;
    this.scrollPageSize = scroll.pageSize;
    spec.scrollOffset = this.scrollOffset;
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    if (key.isPasted) return;
    const nextScroll = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.scrollPageSize,
    });
    if (nextScroll !== undefined && nextScroll !== this.scrollOffset) {
      this.scrollOffset = nextScroll;
      this.ctx?.requestRender();
      return;
    }
    if (key.ctrl || key.meta) return;
    if (key.sequence === "s") {
      this.commit(false);
      return;
    }
    switch (key.name) {
      case "left":
        this.move(-1);
        return;
      case "right":
        this.move(1);
        return;
      case "tab":
        if (this.ultracodeAvailable) {
          this.ultracode = !this.ultracode;
          this.ctx?.requestRender();
        }
        return;
      case "return":
        this.commit(true);
        return;
      case "escape":
        this.close();
        return;
    }
  }

  private move(delta: number): void {
    this.idx = Math.max(0, Math.min(this.levels.length - 1, this.idx + delta));
    this.ctx?.requestRender();
  }

  private commit(persistDefault: boolean): void {
    const level = this.levels[this.idx];
    const state = readStringViewBrokerState();
    if (this.ultracode) {
      applyBrokerEvent(
        { kind: "set_ultracode", enabled: true, ...(level ? { effort: level } : {}) },
        { ultracode: true, effort: level ?? null },
      );
      if (level) {
        void updateConfig((config) => {
          config.ultracodeEffort = level;
        });
      }
      if (state.ultracode !== true || state.effort !== level) {
        const feedback =
          level && state.effort !== level
            ? setEffortFeedback(level, false)
            : ultracodeFeedback(true, level ?? null);
        recordPanelCommitRef.current("effort", feedback);
      }
    } else if (level) {
      applyBrokerEvent({ kind: "set_effort", effort: level }, { effort: level, ultracode: false });
      if (persistDefault) {
        void updateConfig((config) => {
          config.effortLevel = level;
        });
      }
      if (state.effort !== level || state.ultracode === true) {
        recordPanelCommitRef.current("effort", setEffortFeedback(level, persistDefault));
      }
    } else if (state.ultracode === true) {
      applyBrokerEvent({ kind: "set_ultracode", enabled: false }, { ultracode: false });
      recordPanelCommitRef.current("effort", ultracodeFeedback(false, null));
    }
    this.close();
  }
}

function muted(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}

function sliderLayout(levels: EffortLevel[]): { width: number; positions: number[] } {
  const positions: number[] = [];
  let width = 0;
  levels.forEach((level, index) => {
    if (index > 0) width += LABEL_GAPS[index - 1] ?? 1;
    positions.push(width + Math.floor((level.length - 1) / 2));
    width += level.length;
  });
  return { width: Math.max(width, 14), positions };
}

function labelLine(levels: EffortLevel[], idx: number): string {
  return levels
    .map((level, index) => {
      const gap = index === 0 ? "" : " ".repeat(LABEL_GAPS[index - 1] ?? 1);
      return (
        gap +
        renderTextWithStyles(level, {
          color: index === idx ? effortColor(level) : Color.muted,
          bold: index === idx,
        })
      );
    })
    .join("");
}

export function createEffortPanel(close: () => void): StringViewPanel {
  return new EffortPanel(close);
}
