import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { wrapText } from "@/terminal-runtime/text/plain-wrap.ts";
import type { TerminalTextStyle } from "@/terminal-runtime/text/style-model.js";
import { Color } from "@/ui/theme/theme.ts";

/**
 * Where creating the account key stands. `offer` asks before anything is made;
 * `code` shows the one copy of the recovery code until the user confirms saving
 * it; `taken` means another device created the key first.
 */
export type KeyCreationPhase = "offer" | "creating" | "code" | "confirming" | "taken" | "failed";

export interface KeyCreationViewState {
  phase: KeyCreationPhase;
  /** The key already exists here and only its recovery code is being replaced. */
  newCodeOnly: boolean;
  /** Present only while `code` or `confirming` shows it. */
  code: string | null;
  error: string | null;
}

export const KEY_CREATION_TITLE = "Account key";

const TITLE: TerminalTextStyle = { color: Color.text, bold: true };
const TEXT: TerminalTextStyle = { color: Color.text };
const MUTED: TerminalTextStyle = { color: Color.muted };
const WARNING: TerminalTextStyle = { color: Color.warning };
const BUSY: TerminalTextStyle = { color: Color.muted, dim: true };
const ERROR: TerminalTextStyle = { color: Color.error };

/** One paragraph wrapped to the panel, so no sentence is cut at a narrow width. */
function paragraph(text: string, style: TerminalTextStyle, width: number): string[] {
  return wrapText(text, width).map((line) => renderTextWithStyles(line, style));
}

function offerLines(newCodeOnly: boolean, width: number): string[] {
  if (newCodeOnly) {
    return [
      ...paragraph("Show a new recovery code?", TITLE, width),
      "",
      ...paragraph(
        "The recovery code of this account key was never confirmed as saved.",
        WARNING,
        width,
      ),
      ...paragraph("A new code replaces it; any earlier code stops working.", TEXT, width),
      "",
      ...paragraph("Enter to show it · Esc to cancel", MUTED, width),
    ];
  }
  return [
    ...paragraph("Create this account's key on this CLI?", TITLE, width),
    "",
    ...paragraph(
      "No device holds an account key yet. It lets this CLI link phones and run Remote.",
      TEXT,
      width,
    ),
    ...paragraph(
      "A recovery code is shown once; it is the only way back to the key if every device that holds it is lost.",
      TEXT,
      width,
    ),
    "",
    ...paragraph("Enter to create · Esc to cancel", MUTED, width),
  ];
}

function codeLines(state: KeyCreationViewState, width: number): string[] {
  const lines = [
    ...paragraph("Your recovery code", TITLE, width),
    "",
    ...paragraph(state.code ?? "", { color: Color.panelAccent, bold: true }, width),
    "",
    ...paragraph(
      "Write it down now and keep it somewhere safe. It is shown only this once and is not stored on this machine.",
      WARNING,
      width,
    ),
    ...paragraph("It restores the account key on a device that lost it.", MUTED, width),
    "",
  ];
  if (state.phase === "confirming") return [...lines, ...paragraph("Confirming…", BUSY, width)];
  if (state.error) {
    lines.push(...paragraph(`Confirmation did not finish: ${state.error}`, ERROR, width), "");
  }
  lines.push(...paragraph("S once you saved it · Esc to leave without confirming", MUTED, width));
  return lines;
}

export function keyCreationBodyLines(state: KeyCreationViewState, width: number): string[] {
  switch (state.phase) {
    case "offer":
      return offerLines(state.newCodeOnly, width);
    case "creating":
      return paragraph(
        state.newCodeOnly ? "Issuing a new recovery code…" : "Creating the account key…",
        BUSY,
        width,
      );
    case "code":
    case "confirming":
      return codeLines(state, width);
    case "taken":
      return [
        ...paragraph(
          "Another device created this account's key first.",
          { ...WARNING, bold: true },
          width,
        ),
        ...paragraph("Nothing was stored on this CLI.", TEXT, width),
        "",
        ...paragraph(
          "Approve this CLI from a device that holds the key, or use the recovery code.",
          TEXT,
          width,
        ),
        "",
        ...paragraph("Enter to link this CLI · Esc to go back", MUTED, width),
      ];
    case "failed":
      return [
        ...paragraph(
          state.newCodeOnly ? "No new recovery code yet" : "The account key was not created",
          { ...ERROR, bold: true },
          width,
        ),
        ...paragraph(state.error ?? "unknown error", ERROR, width),
        "",
        ...paragraph("Enter to try again · Esc to go back", MUTED, width),
      ];
  }
}

export function keyCreationFooterHints(state: KeyCreationViewState): [string, string][] {
  const back: [string, string] = ["Esc/←", "back"];
  switch (state.phase) {
    case "offer":
      return [["Enter", state.newCodeOnly ? "show new code" : "create"], back];
    case "code":
      return [
        ["S", "I saved it"],
        ["Esc/←", "leave unconfirmed"],
      ];
    case "taken":
      return [["Enter", "link this CLI"], back];
    case "failed":
      return [["Enter", "try again"], back];
    default:
      return [];
  }
}
