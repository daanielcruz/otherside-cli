import { statSync } from "node:fs";
import { basename } from "node:path";
import type { ExtAction, ExtList, ExtRow } from "@/engine/extensions/types.ts";
import { countedNoun, HELD_KIND_NAMES } from "@/engine/folder-trust/held-counts.ts";
import { projectConfigKey } from "@/kernel/config/config.ts";
import { trustDecisions, trustKeyFor } from "@/kernel/config/project-trust.ts";
import { canonicalizeCwd } from "@/kernel/std/fs/paths.ts";
import { joinedNames } from "./items.ts";
import { heldKinds, TRUST_ACTIONS, type TrustState, trustListActions } from "./rows.ts";

/** One folder of the list across folders: its trust as read now, and whether it is still there. */
export interface TrustFolder {
  state: TrustState;
  exists: boolean;
  /** Its trust is given for this session alone. */
  sessionOnly: boolean;
}

const GROUPS = [
  { id: "untrusted", label: "Not trusted" },
  { id: "trusted", label: "Trusted" },
];

export const NO_FOLDERS = {
  title: "No folders yet",
  text: "Open a project here or in the terminal and answer its trust question to see it listed.",
};

function isFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** One folder's trust as the list across folders reads it. */
export function trustFolder(
  folder: string,
  readState: (folder: string) => TrustState,
): TrustFolder {
  const key = projectConfigKey(folder);
  const decision = trustDecisions().find((candidate) => candidate.folder === key);
  return {
    state: readState(folder),
    exists: isFolder(folder),
    sessionOnly: decision?.sessionOnly === true,
  };
}

/**
 * The folders a trust decision is kept for, then each folder the client knows under the key its
 * trust is kept for; once each. A known folder that is gone is left out.
 */
export function trustFolders(
  known: readonly string[],
  readState: (folder: string) => TrustState,
): TrustFolder[] {
  const decisions = trustDecisions();
  const sessionOnly = new Set(
    decisions
      .filter((decision) => decision.sessionOnly)
      .map((decision) => canonicalizeCwd(decision.folder)),
  );
  // A key may spell its folder in its own way; the list names each folder once, as it is.
  const folders = new Set(decisions.map((decision) => canonicalizeCwd(decision.folder)));
  for (const folder of known)
    if (isFolder(folder)) folders.add(canonicalizeCwd(trustKeyFor(folder)));
  return [...folders].map((folder) => ({
    state: readState(folder),
    exists: isFolder(folder),
    sessionOnly: sessionOnly.has(folder),
  }));
}

/** "Carries 2 hooks and 1 allow rule": what the folder's own files would apply once trusted. */
function carried(state: TrustState): string {
  const kinds = heldKinds(state.review.items);
  if (kinds.length === 0) return "Carries nothing that needs trust";
  const counts = kinds.map((kind) =>
    countedNoun(
      state.review.items.filter((item) => item.kind === kind).length,
      HELD_KIND_NAMES[kind],
    ),
  );
  return `Carries ${joinedNames(counts)}`;
}

function folderState({ state, exists, sessionOnly }: TrustFolder): ExtRow["state"] {
  if (!exists)
    return {
      tone: "attention",
      label: "Folder not found",
      detail: state.ownKeyTrusted
        ? "Its trust is still saved and applies again if the folder comes back."
        : "It is not trusted.",
    };
  if (state.review.trusted)
    return sessionOnly
      ? { tone: "ok", label: "Trusted for this session" }
      : { tone: "ok", label: "Trusted" };
  return state.review.items.length > 0
    ? {
        tone: "blocked",
        label: "Not trusted",
        detail: "Its own hooks, rules and approvals are not applied.",
      }
    : { tone: "off", label: "Not trusted" };
}

/** The actions one folder offers now: trusting it while it is there and untrusted, or stopping. */
export function folderActions({ state, exists }: TrustFolder): ExtAction[] {
  const actions = trustListActions(state);
  return exists ? actions : actions.filter((action) => action.id !== TRUST_ACTIONS.trust.id);
}

export function folderRow(folder: TrustFolder): ExtRow {
  const path = folder.state.review.folder;
  return {
    id: path,
    kind: "trust_folder",
    title: basename(path) || path,
    description: path,
    group: folder.state.review.trusted ? "trusted" : "untrusted",
    source: { scope: "project", label: carried(folder.state) },
    state: folderState(folder),
    actions: folderActions(folder),
    hasDetail: true,
  };
}

/** Every folder the list knows of, the untrusted first, each in path order. */
export function trustFolderList(folders: readonly TrustFolder[]): ExtList {
  const rows = folders.map(folderRow).sort((a, b) => a.id.localeCompare(b.id));
  const groups = GROUPS.filter((group) => rows.some((row) => row.group === group.id));
  return {
    groups,
    rows: groups.flatMap((group) => rows.filter((row) => row.group === group.id)),
    actions: [],
    notices: [],
    ...(rows.length === 0 ? { empty: NO_FOLDERS } : {}),
  };
}
