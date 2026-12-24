import { signOutOfSessionSignIn } from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import type { Broker } from "@/store/app-store/broker.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  renderFooterPanel,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";

type Phase = "running" | "done" | "error";

/** Opener payload — optional broker to pick which provider's credentials to clear. */
export interface LogoutPanelProps {
  broker?: Broker;
}

/**
 * Logout status overlay on the string model. On mount, signs out of the sign-in
 * the session uses on the active broker provider: its extra sign-in when it has
 * one, else the standard one. The session stays open; Esc or Enter closes.
 */
class LogoutPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private phase: Phase = "running";
  private errorMsg: string | null = null;
  private cancelled = false;
  /** The number of the sign-in that was removed; null for the standard one. */
  private removedNumber: number | null = null;
  private readonly displayProvider: ProviderId;

  constructor(
    private readonly close: () => void,
    props?: LogoutPanelProps,
  ) {
    const fromProps = props?.broker?.read().provider;
    this.displayProvider =
      typeof fromProps === "string" ? fromProps : readStringViewBrokerState().provider;
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.cancelled = false;
    void signOutOfSessionSignIn(getActiveSessionId(), this.displayProvider)
      .then((number) => {
        if (this.cancelled) return;
        this.removedNumber = number;
        this.phase = "done";
        this.ctx?.requestRender();
      })
      .catch((err: unknown) => {
        if (this.cancelled) return;
        this.phase = "error";
        this.errorMsg = err instanceof Error ? err.message : String(err);
        this.ctx?.requestRender();
      });
    ctx.requestRender();
  }

  unmount(): void {
    this.cancelled = true;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const body = [this.statusLine()];
    const spec: FooterPanelSpec = {
      command: "/logout",
      maxRows: this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS,
      body,
      footerHints: [["Esc", "close"]],
    };
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    switch (key.name) {
      case "escape":
        this.close();
        return;
      case "return":
        if (this.phase !== "running") this.close();
        return;
      case "up":
      case "down":
        return;
    }
  }

  private statusLine(): string {
    if (this.phase === "error") {
      return renderTextWithStyles(`logout failed: ${this.errorMsg ?? "unknown error"}`, {
        color: Color.error,
      });
    }
    if (this.phase === "done") {
      return renderTextWithStyles(
        `Signed out of ${providerSignInName(this.displayProvider, this.removedNumber)}. /model picks another model, /login signs in again.`,
        { color: Color.text },
      );
    }
    return renderTextWithStyles("Logging out…", { color: Color.muted });
  }
}

export function createLogoutPanel(close: () => void, props?: LogoutPanelProps): StringViewPanel {
  return new LogoutPanel(close, props);
}
