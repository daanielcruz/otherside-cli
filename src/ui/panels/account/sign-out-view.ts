import type { Peer } from "@/backend/index.ts";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { Color } from "@/ui/theme/theme.ts";

export interface SignOutFacts {
  peers: readonly Peer[];
  accountLinked: boolean;
}

/** What signing this machine out does, stated from what it holds right now. */
export function signOutBodyLines(facts: SignOutFacts, busy: boolean): string[] {
  const warning = (text: string) => renderTextWithStyles(text, { color: Color.warning });
  const lines = [
    renderTextWithStyles("Sign out of this machine?", { color: Color.text, bold: true }),
    "",
    warning("Every otherside session on this machine signs out, not only this one."),
  ];
  if (facts.peers.length > 0) {
    const names = facts.peers.map((peer) => peer.label).join(", ");
    const noun = facts.peers.length === 1 ? "device" : "devices";
    lines.push(warning(`Unpairs ${facts.peers.length} ${noun}: ${names}.`));
  }
  if (facts.accountLinked) {
    lines.push(warning("Erases the account key here; Remote loses access to it."));
    lines.push(
      renderTextWithStyles(
        "To get it back: approve this CLI from a device that holds the key, or enter",
        { color: Color.muted },
      ),
    );
    lines.push(
      renderTextWithStyles("your recovery code. Signing in again does not restore it.", {
        color: Color.muted,
      }),
    );
  }
  lines.push("");
  lines.push(
    busy
      ? renderTextWithStyles("Signing out…", { color: Color.muted, dim: true })
      : renderTextWithStyles("S to sign out · Enter/Esc to cancel", { color: Color.muted }),
  );
  return lines;
}
