import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color } from "@/ui/theme/theme.ts";

export interface RecoveryEntry {
  code: string;
  busy: boolean;
  error: string | null;
}

/** The slice of a key event the entry reads. */
export interface RecoveryEntryKey {
  name?: string | undefined;
  sequence?: string | undefined;
  ctrl?: boolean | undefined;
  meta?: boolean | undefined;
}

const CODE_CHARACTER = /[0-9A-Za-z -]/;
const CODE_MAX_TYPED = 64;

export const EMPTY_RECOVERY_ENTRY: RecoveryEntry = { code: "", busy: false, error: null };

/**
 * The entry after a key, or null when the key is not the entry's to take. Pasted
 * codes arrive as one sequence; anything outside the code's characters is dropped.
 */
export function recoveryEntryKey(
  entry: RecoveryEntry,
  key: RecoveryEntryKey,
): RecoveryEntry | null {
  if (key.name === "backspace" || key.name === "delete") {
    return { ...entry, code: entry.code.slice(0, -1), error: null };
  }
  const typed = key.sequence;
  if (typed === undefined || key.ctrl === true || key.meta === true) return null;
  const kept = [...typed].filter((char) => CODE_CHARACTER.test(char)).join("");
  if (kept.length === 0) return null;
  return { ...entry, code: (entry.code + kept).slice(0, CODE_MAX_TYPED), error: null };
}

export function recoveryBodyLines(entry: RecoveryEntry): string[] {
  const lines = [
    renderTextWithStyles("Enter the recovery code you saved when the account key was made.", {
      color: Color.text,
    }),
    renderTextWithStyles("It stays on this machine; only the sealed copy comes from the broker.", {
      color: Color.muted,
    }),
    "",
    renderTextWithStyles("Recovery code ", { color: Color.muted }) +
      renderTextWithStyles(`${entry.code.toUpperCase()}▏`, { color: Color.text, bold: true }),
  ];
  if (entry.busy) {
    lines.push("", renderTextWithStyles("Checking the code…", { color: Color.muted, dim: true }));
  }
  if (entry.error) {
    lines.push("", renderTextWithStyles(entry.error, { color: Color.error }));
  }
  return lines;
}
