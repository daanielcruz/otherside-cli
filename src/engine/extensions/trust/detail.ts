import { relative } from "node:path";
import type { ExtDetail, ExtRow } from "@/engine/extensions/types.ts";
import { heldItemRun, maskedItem } from "./items.ts";
import { heldKinds, kindTitle, type TrustState, trustRows } from "./rows.ts";

/** The whole review behind `row`: the folder's trust and every item, masked, grouped by kind. */
export function reviewDetail(state: TrustState, row: ExtRow): ExtDetail {
  const { folder, trusted, digest } = state.review;
  const items = state.review.items.map(maskedItem);
  return {
    row,
    detail: { kind: "trust_review", folder, trusted, key: state.key, digest, items },
    sections: [
      {
        title: "Folder",
        lines: [
          { label: "Folder", value: folder },
          { label: "Trust is kept for", value: state.key },
          { label: "State", value: trusted ? "Trusted" : "Not trusted" },
        ],
      },
      ...heldKinds(items).map((kind) => {
        const ofKind = items.filter((item) => item.kind === kind);
        return {
          title: kindTitle(kind, ofKind.length),
          lines: ofKind.map((item) => {
            const run = heldItemRun(item);
            return { label: `${run.label}, in ${relative(folder, item.path)}`, value: run.text };
          }),
        };
      }),
    ],
  };
}

/** The review behind any of one folder's rows. */
export function trustDetail(state: TrustState, rowId: string): ExtDetail | undefined {
  const row = trustRows(state).find((candidate) => candidate.id === rowId);
  return row ? reviewDetail(state, row) : undefined;
}
