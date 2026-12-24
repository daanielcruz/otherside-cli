import { relative } from "node:path";
import type { ExtAction, ExtList, ExtNotice, ExtRow } from "@/engine/extensions/types.ts";
import type { FolderTrustReview, HeldItem } from "@/engine/folder-trust/held-content.ts";
import {
  type CountedNoun,
  countedNoun,
  HELD_KIND_NAMES,
} from "@/engine/folder-trust/held-counts.ts";
import { heldItemRun, maskedItem } from "./items.ts";

/** The folder's trust as the area reads it, once per request. */
export interface TrustState {
  review: FolderTrustReview;
  /** Where the folder's trust is kept: the checkout it belongs to, else the folder itself. */
  key: string;
  /** The key itself is trusted, not a folder above it. */
  ownKeyTrusted: boolean;
  /** Trusting it would last for this process only. */
  homeFolder: boolean;
}

const TRUST_KIND_NAMES: Readonly<Record<HeldItem["kind"], CountedNoun>> = {
  ...HELD_KIND_NAMES,
  plugin_enabled: ["plugin switched on by the repository", "plugins switched on by the repository"],
  server_approval: [
    "MCP server approved by the repository",
    "MCP servers approved by the repository",
  ],
  agent: [
    "agent file that sets its own permission mode, hooks or servers",
    "agent files that set their own permission mode, hooks or servers",
  ],
};

const GROUP = { id: "folder", label: "Carried by this folder's own files" };
const DESCRIPTION_LIMIT = 300;

export const TRUST_ACTIONS = {
  trust: { id: "trust", label: "Trust this folder…", effect: "execute", tone: "primary" },
  untrust: { id: "untrust", label: "Stop trusting this folder…", effect: "change", tone: "danger" },
} as const satisfies Record<string, ExtAction>;

/** What every other area's list says of an untrusted folder that holds something back. */
export const REVIEW_TRUST_ACTION = {
  id: "review_trust",
  label: "Review and trust",
  effect: "none",
} as const satisfies ExtAction;

export const UNTRUSTED_FOLDER_NOTICE: ExtNotice = {
  tone: "blocked",
  text: "This folder is not trusted: its hooks, allow rules and approvals are not applied.",
  action: REVIEW_TRUST_ACTION,
};

export const HOME_FOLDER_REFUSAL =
  "Your home folder cannot be trusted as a whole. Open a project folder inside it.";

/** The kinds of item the review lists, in the order they first appear. */
export function heldKinds(items: readonly HeldItem[]): HeldItem["kind"][] {
  return [...new Set(items.map((item) => item.kind))];
}

export function kindTitle(kind: HeldItem["kind"], count: number): string {
  return countedNoun(count, TRUST_KIND_NAMES[kind]);
}

/** One line of at most 300 characters. */
function oneLine(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").slice(0, DESCRIPTION_LIMIT);
}

function trustRow(state: TrustState, kind: HeldItem["kind"]): ExtRow {
  const items = state.review.items.filter((item) => item.kind === kind);
  const files = [...new Set(items.map((item) => item.path))];
  return {
    id: kind,
    kind: "trust_item",
    title: kindTitle(kind, items.length),
    description: oneLine(heldItemRun(maskedItem(items[0]!)).text),
    group: GROUP.id,
    source: {
      scope: "project",
      label: "Project",
      ...(files.length === 1 ? { location: relative(state.review.folder, files[0]!) } : {}),
    },
    state: state.review.trusted
      ? { tone: "ok", label: "Applied" }
      : { tone: "blocked", label: "Folder not trusted" },
    actions: [],
    hasDetail: true,
  };
}

export function trustRows(state: TrustState): ExtRow[] {
  return heldKinds(state.review.items).map((kind) => trustRow(state, kind));
}

/** The list actions the folder's trust offers now. */
export function trustListActions(state: TrustState): ExtAction[] {
  const actions: ExtAction[] = [];
  if (!state.review.trusted)
    actions.push(
      state.homeFolder
        ? { ...TRUST_ACTIONS.trust, disabled: HOME_FOLDER_REFUSAL }
        : TRUST_ACTIONS.trust,
    );
  if (state.ownKeyTrusted) actions.push(TRUST_ACTIONS.untrust);
  return actions;
}

function keyNotice(state: TrustState): ExtNotice[] {
  if (state.key === state.review.folder) return [];
  return [
    {
      tone: "attention",
      text: `Trust is kept for ${state.key}, the checkout this folder belongs to.`,
    },
  ];
}

export function trustList(state: TrustState): ExtList {
  const rows = trustRows(state);
  return {
    groups: rows.length > 0 ? [GROUP] : [],
    rows,
    actions: trustListActions(state),
    notices: keyNotice(state),
    ...(rows.length === 0
      ? { empty: { title: "Nothing held back", text: "Nothing in this folder needs your trust." } }
      : {}),
  };
}
