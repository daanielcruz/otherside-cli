import { type ResetOffer, subscribeUsageResets } from "@/engine/session/usage/resets.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import {
  FALLBACK_TERMINAL_ROWS,
  type ListPanelSpec,
  renderListPanel,
} from "@/ui/chrome/string-view-panel.ts";
import {
  ResetConfirmation,
  resetChoiceLabel,
  usableResetOffer,
} from "@/ui/panels/quota/reset-confirm.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

/** Opener payload. */
export interface QuotaOverlayProps {
  onSwitchModel?: () => void;
  onDismiss?: () => void;
  /** The provider whose reset can refill the conversation's own stop, when one can. */
  provider?: ProviderId;
}

type OptionKey = "reset" | "switch" | "stop";
type Option = { key: OptionKey; label: string };

const OPTION_LABELS: Readonly<Record<Exclude<OptionKey, "reset">, string>> = {
  switch: "Switch model",
  stop: "Stop and wait for limit to reset",
};

/**
 * Quota exhausted chooser on the string model: use a reset when the provider holds a usable
 * one, switch model, or stop and wait; Enter or the option's number activates, Escape (or Ctrl+C) dismisses.
 * A reset whose status lands after the panel opened joins at the end, so a number never
 * changes what it does. Callbacks come from the opener payload when present, else `close()`.
 */
class QuotaPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private selected = 0;
  private readonly onSwitchModel: () => void;
  private readonly onDismiss: () => void;
  private readonly provider: ProviderId | undefined;
  private keys: OptionKey[];
  private confirmation: ResetConfirmation | undefined;
  private unsubscribeResets: (() => void) | undefined;

  constructor(close: () => void, props?: QuotaOverlayProps) {
    this.onSwitchModel = props?.onSwitchModel ?? close;
    this.onDismiss = props?.onDismiss ?? close;
    this.provider = props?.provider;
    this.keys = [...(this.resetOffer() ? (["reset"] as const) : []), "switch", "stop"];
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    if (this.provider) this.unsubscribeResets = subscribeUsageResets(() => this.resetsChanged());
    ctx.requestRender();
  }

  unmount(): void {
    this.unsubscribeResets?.();
    this.unsubscribeResets = undefined;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    if (this.confirmation) return this.confirmation.render(width);
    const spec: ListPanelSpec = {
      title: "What do you want to do?",
      items: this.options().map((opt, idx) => ({
        id: opt.key,
        label: `${idx + 1}. ${opt.label}`,
      })),
      cursor: this.selected,
      maxRows: this.terminalRows(),
      footerHints: [
        ["Enter", "confirm"],
        ["Esc", "cancel"],
      ],
    };
    return renderListPanel(spec, width);
  }

  handleKey(key: KeyEventData): boolean | void {
    if (this.confirmation) {
      this.confirmation.handleKey(key);
      return true;
    }
    if (key.ctrl && key.name === "c") {
      this.onDismiss();
      return true;
    }

    switch (key.name) {
      case "up":
        this.move(-1);
        return;
      case "down":
        this.move(1);
        return;
      case "tab":
        this.move(key.shift ? -1 : 1);
        return;
      case "return":
        this.activate();
        return;
      case "escape":
        this.onDismiss();
        return;
    }

    const number = Number(key.sequence);
    if (Number.isInteger(number) && number >= 1 && number <= this.options().length) {
      this.selected = number - 1;
      this.activate();
    }
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }

  private resetOffer(): ResetOffer | undefined {
    return this.provider ? usableResetOffer(this.provider) : undefined;
  }

  private options(): Option[] {
    const offer = this.resetOffer();
    return this.keys.flatMap((key): Option[] => {
      if (key === "reset") return offer ? [{ key, label: resetChoiceLabel(offer) }] : [];
      return [{ key, label: OPTION_LABELS[key] }];
    });
  }

  private resetsChanged(): void {
    if (this.confirmation && !this.confirmation.isWorking() && !this.confirmation.liveOffer())
      this.confirmation = undefined;
    const offered = this.keys.includes("reset");
    if (this.resetOffer()) {
      if (!offered) this.keys = [...this.keys, "reset"];
    } else if (offered) {
      this.keys = this.keys.filter((key) => key !== "reset");
      this.selected = Math.min(this.selected, this.options().length - 1);
    }
    this.ctx?.requestRender();
  }

  private move(delta: number): void {
    const n = this.options().length;
    this.selected = (this.selected + delta + n) % n;
    this.ctx?.requestRender();
  }

  private activate(): void {
    const choice = this.options()[this.selected]?.key;
    if (choice === "reset") this.confirmReset();
    else if (choice === "switch") this.onSwitchModel();
    else if (choice === "stop") this.onDismiss();
  }

  private confirmReset(): void {
    const offer = this.resetOffer();
    if (!this.provider || !offer) return;
    this.confirmation = new ResetConfirmation({
      provider: this.provider,
      offer,
      keep: () => {
        this.confirmation = undefined;
        this.ctx?.requestRender();
      },
      close: () => {
        if (this.ctx) this.onDismiss();
      },
      requestRender: () => this.ctx?.requestRender(),
      terminalRows: () => this.terminalRows(),
    });
    this.ctx?.requestRender();
  }
}

function narrowProps(props: unknown): QuotaOverlayProps | undefined {
  if (typeof props !== "object" || props === null) return undefined;
  const record = props as Record<string, unknown>;
  const out: QuotaOverlayProps = {};
  if (typeof record.onSwitchModel === "function") {
    out.onSwitchModel = record.onSwitchModel as () => void;
  }
  if (typeof record.onDismiss === "function") {
    out.onDismiss = record.onDismiss as () => void;
  }
  if (typeof record.provider === "string" && isProviderId(record.provider))
    out.provider = record.provider;
  return out;
}

export function createQuotaPanel(close: () => void, props?: unknown): StringViewPanel {
  return new QuotaPanel(close, narrowProps(props));
}
