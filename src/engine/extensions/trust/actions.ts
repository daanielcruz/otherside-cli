import { basename } from "node:path";
import type { ConfirmationContent } from "@/engine/extensions/confirmations.ts";
import { heldItemRun, maskedItem } from "./items.ts";
import type { TrustState } from "./rows.ts";

/** Trusting the folder: every item it carries, verbatim, and what taking effect means. */
export function trustConfirmation(state: TrustState): ConfirmationContent {
  const items = state.review.items;
  return {
    title: `Trust ${basename(state.key)}?`,
    effect: "execute",
    summary:
      items.length > 0
        ? "The folder's own hooks, rules and approvals will take effect, here and in the terminal."
        : "Nothing in this folder needs trust today; what it adds later will take effect without asking again.",
    runs: items.map((item) => heldItemRun(maskedItem(item))),
    warnings: [],
    confirmLabel: "Trust folder",
    danger: false,
  };
}

export function untrustConfirmation(state: TrustState): ConfirmationContent {
  return {
    title: `Stop trusting ${basename(state.key)}?`,
    effect: "change",
    summary:
      "The folder's own hooks, rules and approvals will stop taking effect, here and in the terminal, until it is trusted again.",
    runs: [],
    warnings: [],
    confirmLabel: "Stop trusting",
    danger: true,
  };
}
