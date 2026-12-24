import { signOutRemote } from "@/backend/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { errText } from "@/ui/panels/account/data.ts";
import { type SignOutFacts, signOutBodyLines } from "@/ui/panels/account/sign-out-view.ts";
import { Color } from "@/ui/theme/theme.ts";

/**
 * The machine-wide sign-out: `S` confirms, Enter cancels, and a failure stays
 * on this view so the user sees it and can press `S` again.
 */
export class SignOutFlow {
  private busyNow = false;
  private error: string | null = null;
  private disposed = false;

  constructor(
    private readonly repaint: () => void,
    private readonly onSignedOut: () => void,
    private readonly onCancel: () => void,
    private readonly run: () => Promise<void> = signOutRemote,
  ) {}

  get busy(): boolean {
    return this.busyNow;
  }

  reset(): void {
    this.error = null;
  }

  dispose(): void {
    this.disposed = true;
  }

  handleKey(key: KeyEventData): void {
    if (this.busyNow) return;
    if (key.sequence === "s" || key.sequence === "S") this.signOut();
    else if (panelKey(key) === "confirm") this.onCancel();
  }

  bodyLines(facts: SignOutFacts): string[] {
    const lines = signOutBodyLines(facts, this.busyNow);
    if (this.error) {
      lines.push(
        "",
        renderTextWithStyles(`Sign-out did not finish: ${this.error}`, { color: Color.error }),
      );
    }
    return lines;
  }

  private signOut(): void {
    this.busyNow = true;
    this.error = null;
    this.repaint();
    void this.run()
      .then(() => {
        if (this.disposed) return;
        this.busyNow = false;
        this.onSignedOut();
      })
      .catch((err: unknown) => {
        if (this.disposed) return;
        this.busyNow = false;
        this.error = errText(err);
        this.repaint();
      });
  }
}
