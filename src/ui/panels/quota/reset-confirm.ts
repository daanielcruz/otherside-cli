import {
  performReset,
  type ResetOffer,
  readResetStatus,
  USAGE_RESET_MESSAGES,
  usageResetsSnapshot,
} from "@/engine/session/usage/resets.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { registerFrameClient } from "@/ui/chrome/progress/frame-clients.ts";
import { spinnerFrame } from "@/ui/chrome/progress/index.ts";
import {
  type FooterPanelSpec,
  footerPanelBodyBudget,
  labelColumnWidth,
  listOverflowLine,
  panelContentWidth,
  renderFooterPanel,
  renderPanelRowLine,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import { formatUsageResetText } from "@/ui/panels/usage/data.ts";
import { Color } from "@/ui/theme/theme.ts";

/** The reset a person may use now: the provider's first offer, when it is usable. */
export function usableResetOffer(provider: ProviderId): ResetOffer | undefined {
  const offer = usageResetsSnapshot(provider)?.offers[0];
  return offer?.usable ? offer : undefined;
}

/** A reset's expiry in the words the usage panel uses for reset times. */
export function resetExpiryText(iso: string | undefined): string | null {
  return iso === undefined ? null : formatUsageResetText(iso, true, true);
}

/** `Use a 5-hour reset (2 left, until …)`: what choosing it opens, with the count before it. */
export function resetChoiceLabel(offer: ResetOffer): string {
  const until = resetExpiryText(offer.expiresAt);
  return `Use a ${offer.label} (${offer.left} left${until ? `, until ${until}` : ""})`;
}

function resetCostText(offer: ResetOffer): string {
  const spend =
    offer.left === 1 ? "This uses your last one." : `This uses 1 of your ${offer.left}.`;
  return `Refills your ${offer.refills} now. ${spend}`;
}

export interface ResetConfirmationHost {
  provider: ProviderId;
  offer: ResetOffer;
  /** Back to where the confirmation opened; nothing was spent. */
  keep: () => void;
  /** Closes the panel; called at most once, when the person leaves or the request ends. */
  close: () => void;
  requestRender: () => void;
  terminalRows: () => number;
}

const CHOICES = ["Keep it", "Use it"] as const;

/**
 * The one step that spends a reset: says what it refills and what it uses, starts on
 * Keep it, and sends the request only from Use it. While the request runs, keys do
 * nothing but Ctrl+C, which closes the panel and leaves the request to finish; its
 * outcome is recorded either way.
 */
export class ResetConfirmation {
  private cursor = 0;
  private working = false;
  private closed = false;
  private stopFrames: (() => void) | undefined;

  constructor(private readonly host: ResetConfirmationHost) {}

  /** The offer this confirmation is about while it is still the first usable one. */
  liveOffer(): ResetOffer | undefined {
    const live = usableResetOffer(this.host.provider);
    return live?.id === this.host.offer.id ? live : undefined;
  }

  isWorking(): boolean {
    return this.working;
  }

  render(width: number): string[] {
    const offer = this.liveOffer() ?? this.host.offer;
    const contentWidth = panelContentWidth(width);
    const descriptionLines = wrapProse(resetCostText(offer), contentWidth).map((line) =>
      renderTextWithStyles(line, { color: Color.text }),
    );
    const tailLines: string[] = this.working
      ? [
          renderTextWithStyles(spinnerFrame(Date.now()), { color: Color.primary, bold: true }) +
            renderTextWithStyles(` Using a ${offer.label}…`, { color: Color.text }),
        ]
      : CHOICES.map((label, index) =>
          renderPanelRowLine(
            { label, selected: index === this.cursor },
            contentWidth,
            labelColumnWidth(CHOICES),
          ),
        );
    const maxRows = this.host.terminalRows();
    const spec: FooterPanelSpec = {
      title: `Use a ${offer.label}?`,
      body: [],
      maxRows,
      footerHints: this.working
        ? [["Ctrl+C", "close"]]
        : [
            ["Enter", "confirm"],
            ["Esc", "keep it"],
          ],
    };
    const budget = footerPanelBodyBudget(spec, maxRows, width);
    const full = [...descriptionLines, "", ...tailLines];
    if (full.length <= budget) {
      spec.body = full;
      return renderFooterPanel(spec, width);
    }
    const fittedTail =
      tailLines.length <= budget
        ? tailLines
        : windowedListBody({
            items: tailLines,
            cursor: this.cursor,
            budgetRows: budget,
            renderItem: (row) => [row],
            maxWidth: contentWidth,
          }).lines;
    const descBudget = Math.max(0, budget - fittedTail.length);
    const fittedDesc =
      descBudget === 0
        ? []
        : descBudget >= descriptionLines.length
          ? descriptionLines
          : descBudget === 1
            ? [listOverflowLine("down", descriptionLines.length, undefined)]
            : [
                ...descriptionLines.slice(0, descBudget - 1),
                listOverflowLine("down", descriptionLines.length - (descBudget - 1), undefined),
              ];
    spec.body = [...fittedDesc, ...fittedTail];
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    if (key.ctrl && key.name === "c") {
      if (this.working) this.close();
      else this.host.keep();
      return;
    }
    if (this.working) return;
    switch (key.name) {
      case "escape":
        this.host.keep();
        return;
      case "up":
      case "down":
      case "tab":
        this.cursor = 1 - this.cursor;
        this.host.requestRender();
        return;
      case "return":
        if (this.cursor === 0) this.host.keep();
        else this.use();
        return;
    }
  }

  private use(): void {
    const offer = this.liveOffer();
    if (!offer) {
      this.host.keep();
      return;
    }
    this.working = true;
    this.stopFrames = registerFrameClient(() => this.working);
    this.host.requestRender();
    const { provider } = this.host;
    void performReset(provider, offer.id).then(
      ({ outcome, message }) => {
        // The count left is read again so the next look at it is not the one just spent.
        if (outcome === "reset") void readResetStatus(provider, { atLimit: false });
        this.finish(message);
      },
      () => this.finish(USAGE_RESET_MESSAGES.unconfirmed),
    );
  }

  private finish(message: string): void {
    this.working = false;
    this.stopFrames?.();
    this.close();
    recordPanelCommitRef.current("usage", message);
  }

  private close(): void {
    if (this.closed) return;
    this.closed = true;
    this.host.close();
  }
}
