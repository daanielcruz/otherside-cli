import { conversationConfirmQuestion } from "@/engine/voice/conversation-route.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import { overlayStack } from "@/store/overlay-stack/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  listOverflowLine,
  panelContentWidth,
  renderFooterPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/** What the first-time question opens with, and how it answers: a provider, or null. */
export interface ConversationFallbackProps {
  sessionProvider: ProviderId;
  candidates: readonly ProviderId[];
  onDone: (choice: ProviderId | null) => void;
}

const TITLE = "Spoken conversation";
const INPUT_GUIDE = "Enter to confirm · Esc to cancel";

/**
 * Asks once which provider holds spoken conversations when the session's own cannot.
 * The question names the provider; each candidate is a row and the last row declines.
 */
class ConversationFallbackPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private cursor = 0;
  private settled = false;

  constructor(
    private readonly close: () => void,
    private readonly props: ConversationFallbackProps | undefined,
  ) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    ctx.requestRender();
  }

  unmount(): void {
    this.settle(null);
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const candidates = this.props?.candidates ?? [];
    const first = candidates[this.cursor] ?? candidates[0];
    const question =
      first && this.props ? conversationConfirmQuestion(first, this.props.sessionProvider) : "";
    const maxRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const spec: FooterPanelSpec = {
      title: TITLE,
      flushTop: true,
      maxRows,
      body: [],
    };
    const optionLines = this.options().map((label, index) => this.optionLine(label, index));
    const guideLine = renderTextWithStyles(INPUT_GUIDE, { color: Color.muted });
    const fullBody = [question, "", ...optionLines, "", guideLine];
    const budget = footerPanelBodyBudget(spec, maxRows, width);
    if (fullBody.length <= budget) {
      spec.body = fullBody;
      return renderFooterPanel(spec, width);
    }
    const questionLines = question ? wrapProse(question, panelContentWidth(width)) : [];
    const optionsBudget = Math.min(
      optionLines.length,
      Math.max(1, budget - (questionLines.length > 0 && budget > 1 ? 1 : 0)),
    );
    const fittedOptions = windowedListBody({
      items: optionLines,
      cursor: this.cursor,
      budgetRows: optionsBudget,
      renderItem: (row) => [row],
      maxWidth: panelContentWidth(width),
    }).lines;
    const remaining = Math.max(0, budget - fittedOptions.length);
    const includeGuide = remaining >= 2 && fittedOptions.length + 1 <= budget;
    const descBudget = Math.max(0, remaining - (includeGuide ? 1 : 0));
    const fittedQuestion =
      descBudget === 0 || questionLines.length === 0
        ? []
        : descBudget >= questionLines.length
          ? questionLines
          : descBudget === 1
            ? [listOverflowLine("down", questionLines.length, undefined)]
            : [
                ...questionLines.slice(0, descBudget - 1),
                listOverflowLine("down", questionLines.length - (descBudget - 1), undefined),
              ];
    spec.body = [...fittedQuestion, ...fittedOptions, ...(includeGuide ? [guideLine] : [])];
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    if (key.name === "escape") this.choose(null);
    else {
      const count = this.options().length;
      const moved = listSelectKey(key, { cursor: this.cursor, count });
      if (moved) this.cursor = moved.cursor;
      if (key.name === "return" || moved?.activate) {
        this.choose(this.props?.candidates[this.cursor] ?? null);
      }
    }
    this.ctx?.requestRender();
  }

  private options(): string[] {
    const candidates = this.props?.candidates ?? [];
    return [...candidates.map((provider) => `Use ${providerDisplayName(provider)}`), "Not now"];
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

  private choose(choice: ProviderId | null): void {
    this.settle(choice);
    this.close();
  }

  private settle(choice: ProviderId | null): void {
    if (this.settled) return;
    this.settled = true;
    this.props?.onDone(choice);
  }
}

export function createConversationFallbackPanel(
  close: () => void,
  props?: ConversationFallbackProps,
): StringViewPanel {
  return new ConversationFallbackPanel(close, props);
}

/** Asks the first-time question and settles with the chosen provider, or null when declined. */
export function confirmConversationFallback(
  sessionProvider: ProviderId,
  candidates: readonly ProviderId[],
): Promise<ProviderId | null> {
  return new Promise((resolve) => {
    overlayStack.open("conversationFallback", { sessionProvider, candidates, onDone: resolve });
  });
}
