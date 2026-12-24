import type { PairHandle } from "@/backend/index.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { formatMatchCode } from "@/ui/panels/account/access-view.ts";
import type { PairPhase } from "@/ui/panels/account/data.ts";
import { Color } from "@/ui/theme/theme.ts";

const QR_MIN_ROWS = 38;

export interface PairViewState {
  phase: PairPhase;
  error: string | null;
  handle: PairHandle | null;
  accessRequested?: boolean;
  matchCode?: string | null;
}

export function pairBodyLines(state: PairViewState, terminalRows: number): string[] {
  if (state.phase === "confirmed") {
    return [
      renderTextWithStyles("Linked", { color: Color.success, bold: true }),
      renderTextWithStyles(
        "Linked to your account — every device signed in to it can open this CLI's sessions.",
        { color: Color.text },
      ),
      renderTextWithStyles("Remote is now enabled.", { color: Color.muted }),
    ];
  }

  if (state.phase === "failed") {
    const expired = !!state.error && state.error.includes("expired");
    return [
      renderTextWithStyles(expired ? "Link code expired" : "Linking failed", {
        color: expired ? Color.warning : Color.error,
        bold: true,
      }),
      renderTextWithStyles(state.error ?? "unknown error", {
        color: expired ? Color.muted : Color.error,
      }),
      "",
      renderTextWithStyles("Press r to generate a new code.", { color: Color.panelAccent }),
    ];
  }

  if (!state.handle) {
    return [renderTextWithStyles("Preparing link code…", { color: Color.muted })];
  }

  if (state.matchCode) {
    return [
      renderTextWithStyles("Compare this code on the approving device", {
        color: Color.text,
        bold: true,
      }),
      "",
      renderTextWithStyles(formatMatchCode(state.matchCode), {
        color: Color.panelAccent,
        bold: true,
      }),
      "",
      renderTextWithStyles("Approve only if both devices show the same code.", {
        color: Color.warning,
      }),
      renderTextWithStyles("Awaiting account approval…", { color: Color.muted }),
    ];
  }

  if (state.accessRequested) {
    return [
      renderTextWithStyles("Account approval needed", { color: Color.text, bold: true }),
      "",
      renderTextWithStyles("The approval did not include the account key: the code was", {
        color: Color.muted,
      }),
      renderTextWithStyles("typed in, or the account key changed after approval.", {
        color: Color.muted,
      }),
      renderTextWithStyles("Approve this CLI from a device already linked to the account.", {
        color: Color.text,
      }),
      renderTextWithStyles("A comparison code appears here once it answers.", {
        color: Color.text,
      }),
      "",
      renderTextWithStyles("Awaiting account approval…", { color: Color.muted }),
    ];
  }

  const rows = terminalRows;
  const showQr = rows >= QR_MIN_ROWS;
  const expiryMinutes = Math.ceil(state.handle.expiresInSeconds / 60);
  const lines: string[] = [
    renderTextWithStyles("Scan with the otherside app (link new device)", { color: Color.muted }),
    "",
    renderTextWithStyles("Approval code", { color: Color.muted }),
    renderTextWithStyles(state.handle.userCode, { color: Color.panelAccent, bold: true }),
    "",
  ];

  if (showQr) {
    for (const line of state.handle.qr.split("\n")) {
      lines.push(line);
    }
  } else {
    lines.push(
      renderTextWithStyles(`Terminal too small for QR (${rows} rows). Resize or set`, {
        color: Color.muted,
      }),
    );
    lines.push(
      renderTextWithStyles("OTHERSIDE_REMOTE_DEBUG_PAYLOAD=1 to paste payload manually.", {
        color: Color.muted,
      }),
    );
  }

  // Debug-only manual transfer. The payload contains the link secret and
  // the displayed user code, never the secret device code or issued credentials.
  if (process.env.OTHERSIDE_REMOTE_DEBUG_PAYLOAD === "1") {
    lines.push("");
    lines.push(
      renderTextWithStyles("Paste this link payload in the app's debug field:", {
        color: Color.muted,
      }),
    );
    lines.push(renderTextWithStyles(state.handle.payload, { color: Color.text }));
  }

  lines.push("");
  lines.push(renderTextWithStyles("Awaiting approval…", { color: Color.panelAccent }));
  lines.push(
    renderTextWithStyles(`Code expires after ${expiryMinutes} min · press r for a new one`, {
      color: Color.muted,
    }),
  );
  return lines;
}
