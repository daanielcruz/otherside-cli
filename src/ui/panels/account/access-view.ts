import type { AccessRequest } from "@/backend/index.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color } from "@/ui/theme/theme.ts";

export type ApprovalPhase = "waiting" | "matching" | "approving" | "approved" | "failed";

export interface ApprovalViewState {
  request: AccessRequest;
  phase: ApprovalPhase;
  code: string | null;
  error: string | null;
}

const KIND_LABEL: Readonly<Record<AccessRequest["kind"], string>> = {
  app: "phone",
  design_web: "browser",
  cli: "CLI",
};

export function requestDeviceName(request: AccessRequest): string {
  return `${request.label} (${KIND_LABEL[request.kind]})`;
}

/** The six digits in two groups of three, the way both screens print them. */
export function formatMatchCode(code: string): string {
  return `${code.slice(0, 3)} ${code.slice(3)}`;
}

export function requestsEmptyLines(error: string | null): string[] {
  if (error) return [renderTextWithStyles(error, { color: Color.error })];
  return [
    renderTextWithStyles("No device is waiting for approval.", { color: Color.muted }),
    "",
    renderTextWithStyles("Sign in on the new device; its request appears here.", {
      color: Color.muted,
    }),
  ];
}

export function approvalBodyLines(state: ApprovalViewState): string[] {
  const name = requestDeviceName(state.request);
  if (state.phase === "waiting") {
    return [
      renderTextWithStyles(`Approve ${name}?`, { color: Color.text, bold: true }),
      "",
      renderTextWithStyles("Waiting for the device to show its code…", { color: Color.muted }),
    ];
  }
  if (state.phase === "failed") {
    return [
      renderTextWithStyles("Approval stopped", { color: Color.error, bold: true }),
      renderTextWithStyles(state.error ?? "unknown error", { color: Color.error }),
    ];
  }
  if (state.phase === "approved") {
    return [
      renderTextWithStyles("Approved", { color: Color.success, bold: true }),
      renderTextWithStyles(`${name} now opens this account's sessions.`, { color: Color.text }),
    ];
  }
  const lines = [
    renderTextWithStyles(`Approve ${name}?`, { color: Color.text, bold: true }),
    "",
    renderTextWithStyles("Code", { color: Color.muted }),
    renderTextWithStyles(formatMatchCode(state.code ?? ""), {
      color: Color.panelAccent,
      bold: true,
    }),
    "",
  ];
  if (state.phase === "approving") {
    lines.push(renderTextWithStyles("Approving…", { color: Color.muted }));
    return lines;
  }
  lines.push(
    renderTextWithStyles(`Approve only if ${state.request.label} shows this same code.`, {
      color: Color.warning,
    }),
    renderTextWithStyles("Enter approve · d decline · Esc cancel", { color: Color.muted }),
  );
  return lines;
}

export type LinkPhase = "starting" | "waiting" | "compare" | "linked" | "failed";

export interface LinkViewState {
  phase: LinkPhase;
  code: string | null;
  error: string | null;
}

/** This CLI asking the account's key-holding devices to admit it. */
export function linkBodyLines(state: LinkViewState): string[] {
  if (state.phase === "linked") {
    return [
      renderTextWithStyles("Linked", { color: Color.success, bold: true }),
      renderTextWithStyles("This CLI holds the account key again.", { color: Color.text }),
    ];
  }
  if (state.phase === "failed") {
    return [
      renderTextWithStyles("Linking stopped", { color: Color.error, bold: true }),
      renderTextWithStyles(state.error ?? "unknown error", { color: Color.error }),
      "",
      renderTextWithStyles("Press r to ask again.", { color: Color.panelAccent }),
    ];
  }
  if (state.phase === "compare") {
    return [
      renderTextWithStyles("Compare this code on the approving device", {
        color: Color.text,
        bold: true,
      }),
      "",
      renderTextWithStyles(formatMatchCode(state.code ?? ""), {
        color: Color.panelAccent,
        bold: true,
      }),
      "",
      renderTextWithStyles("Approve only if both devices show the same code.", {
        color: Color.warning,
      }),
    ];
  }
  return [
    renderTextWithStyles("Approve this CLI from a device that holds the account key:", {
      color: Color.text,
    }),
    renderTextWithStyles(
      "the otherside app, or another CLI under /remote → Approve a new device.",
      {
        color: Color.muted,
      },
    ),
    "",
    renderTextWithStyles(
      state.phase === "starting" ? "Sending the request…" : "Waiting for an approving device…",
      { color: Color.muted },
    ),
  ];
}
