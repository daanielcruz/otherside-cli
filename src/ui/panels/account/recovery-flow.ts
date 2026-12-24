import { restoreAccountKeyWithRecoveryCode } from "@/backend/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { errText } from "@/ui/panels/account/data.ts";
import {
  EMPTY_RECOVERY_ENTRY,
  type RecoveryEntry,
  recoveryBodyLines,
  recoveryEntryKey,
} from "@/ui/panels/account/recovery-view.ts";

/**
 * The typed recovery code and the restore it starts. `reset` is the one way out:
 * it forgets the code and abandons a restore in flight, so nothing it fetched is
 * stored after the user has left.
 */
export class RecoveryFlow {
  private entry: RecoveryEntry = EMPTY_RECOVERY_ENTRY;
  private restore: AbortController | null = null;

  constructor(
    private readonly repaint: () => void,
    private readonly onRestored: () => void,
  ) {}

  get busy(): boolean {
    return this.entry.busy;
  }

  get typed(): string {
    return this.entry.code;
  }

  reset(): void {
    this.restore?.abort();
    this.restore = null;
    this.entry = EMPTY_RECOVERY_ENTRY;
  }

  handleKey(key: KeyEventData): void {
    if (this.entry.busy) return;
    if (panelKey(key) === "confirm") {
      if (this.entry.code.trim().length > 0) this.submit();
      return;
    }
    const next = recoveryEntryKey(this.entry, key);
    if (next) {
      this.entry = next;
      this.repaint();
    }
  }

  bodyLines(): string[] {
    return recoveryBodyLines(this.entry);
  }

  private submit(): void {
    const restore = new AbortController();
    this.restore = restore;
    this.entry = { ...this.entry, busy: true, error: null };
    this.repaint();
    void restoreAccountKeyWithRecoveryCode({ code: this.entry.code, signal: restore.signal })
      .then(() => {
        if (restore.signal.aborted) return;
        this.reset();
        this.onRestored();
      })
      .catch((err: unknown) => {
        if (restore.signal.aborted) return;
        this.restore = null;
        this.entry = { ...this.entry, busy: false, error: errText(err) };
        this.repaint();
      });
  }
}
