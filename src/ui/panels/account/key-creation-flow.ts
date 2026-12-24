import {
  confirmCurrentRecoveryCode,
  createFirstAccountRoot,
  hasAccountKey,
  issueRecoveryCode,
} from "@/backend/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { errText } from "@/ui/panels/account/data.ts";
import {
  type KeyCreationViewState,
  keyCreationBodyLines,
  keyCreationFooterHints,
} from "@/ui/panels/account/key-creation-view.ts";

export interface KeyCreationEvents {
  /** The account key is now stored here; the panel reloads what depends on it. */
  onKeyStored: () => void;
  /** The user confirmed saving the recovery code. */
  onConfirmed: () => void;
  /** Another device created the key first and the user asked to link instead. */
  onLink: () => void;
}

/**
 * Creating the account's first key here, or a new recovery code for a key
 * created here whose code was never confirmed. The code lives only in this
 * flow's state: it is shown until `S` confirms it was saved, and `reset`
 * forgets it, so leaving the view never brings it back.
 */
export class KeyCreationFlow {
  private state: KeyCreationViewState = {
    phase: "offer",
    newCodeOnly: false,
    code: null,
    error: null,
  };
  private gen = 0;
  private disposed = false;

  constructor(
    private readonly repaint: () => void,
    private readonly events: KeyCreationEvents,
  ) {}

  /** A broker call is running; the view holds until it answers. */
  get busy(): boolean {
    return this.state.phase === "creating" || this.state.phase === "confirming";
  }

  /** Opens on the offer: a new key, or a new code for the key held here. */
  open(): void {
    this.reset();
    this.state = { phase: "offer", newCodeOnly: hasAccountKey(), code: null, error: null };
  }

  /** Forgets the code and drops any answer still on its way. */
  reset(): void {
    this.gen += 1;
    this.state = { phase: "offer", newCodeOnly: false, code: null, error: null };
  }

  dispose(): void {
    this.disposed = true;
    this.reset();
  }

  handleKey(key: KeyEventData): void {
    switch (this.state.phase) {
      case "offer":
      case "failed":
        if (panelKey(key) === "confirm") this.start();
        return;
      case "code":
        if (key.sequence === "s" || key.sequence === "S") this.confirm();
        return;
      case "taken":
        if (panelKey(key) === "confirm") this.events.onLink();
        return;
      default:
        return;
    }
  }

  bodyLines(contentWidth: number): string[] {
    return keyCreationBodyLines(this.state, contentWidth);
  }

  footerHints(): [string, string][] {
    return keyCreationFooterHints(this.state);
  }

  private begin(): () => boolean {
    const gen = ++this.gen;
    return () => !this.disposed && gen === this.gen;
  }

  private start(): void {
    const current = this.begin();
    // A key stored by an earlier attempt needs only a code, never a second key.
    const newCodeOnly = hasAccountKey();
    this.state = { phase: "creating", newCodeOnly, code: null, error: null };
    this.repaint();
    const issued = newCodeOnly
      ? issueRecoveryCode().then((result) => ({ outcome: "created" as const, ...result }))
      : createFirstAccountRoot();
    void issued
      .then((result) => {
        if (!current()) return;
        if (result.outcome === "taken") {
          this.state = { phase: "taken", newCodeOnly, code: null, error: null };
        } else {
          this.state = { phase: "code", newCodeOnly, code: result.recoveryCode, error: null };
          this.events.onKeyStored();
        }
        this.repaint();
      })
      .catch((err: unknown) => {
        if (!current()) return;
        const stored = hasAccountKey();
        this.state = { phase: "failed", newCodeOnly: stored, code: null, error: errText(err) };
        if (stored) this.events.onKeyStored();
        this.repaint();
      });
  }

  private confirm(): void {
    const current = this.begin();
    this.state = { ...this.state, phase: "confirming", error: null };
    this.repaint();
    void confirmCurrentRecoveryCode()
      .then(() => {
        if (!current()) return;
        this.reset();
        this.events.onConfirmed();
      })
      .catch((err: unknown) => {
        if (!current()) return;
        this.state = { ...this.state, phase: "code", error: errText(err) };
        this.repaint();
      });
  }
}
