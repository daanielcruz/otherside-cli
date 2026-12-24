import { formatCost } from "@/engine/session/usage/pricing.ts";
import { formatBytes } from "@/kernel/std/text/format.ts";
import type { ApplyResult } from "./apply.ts";
import type { ImportPreview, SessionAction, SessionPlan } from "./preview.ts";
import type { RelocateResult } from "./relocate.ts";
import { AGENT_STORE_LABEL } from "./source.ts";
import type { ImportRow } from "./types.ts";
import type { UndoResult } from "./undo.ts";

export const PREVIEW_GROUPS = ["import", "convert", "later", "skip"] as const;
export type PreviewGroup = (typeof PREVIEW_GROUPS)[number];

export const PREVIEW_GROUP_TITLES: Readonly<Record<PreviewGroup, string>> = {
  import: "Will be imported",
  convert: "Will be converted",
  later: "Available in a later version",
  skip: "Will be skipped",
};

/** One line of a preview: what, and why or how. */
export interface PreviewItem {
  readonly id: string;
  readonly group: PreviewGroup;
  readonly title: string;
  readonly detail: string;
}

export const PREVIEW_FOOTER =
  "Nothing is copied from your credentials or account. Undo removes exactly what this import adds.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function plural(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}

function day(at: number, withYear: boolean): string {
  const date = new Date(at);
  const base = `${date.getDate()} ${MONTHS[date.getMonth()]}`;
  return withYear ? `${base} ${date.getFullYear()}` : base;
}

/** "3 Mar – 9 Nov 2026", or one day when both ends fall on it. */
export function dateRange(from: number | null, to: number | null): string {
  if (from === null || to === null) return "no dates";
  const start = new Date(from);
  const end = new Date(to);
  const sameDay = start.toDateString() === end.toDateString();
  if (sameDay) return day(to, true);
  return `${day(from, start.getFullYear() !== end.getFullYear())} – ${day(to, true)}`;
}

/** The state word a menu row ends in. */
export function rowStatusLabel(row: ImportRow): string {
  const imported = statusWord(row);
  if (row.status === "nothing") return imported;
  if (row.directoryState === "missing") return `${imported} · folder not found`;
  if (row.directoryState === "guess") return `${imported} · folder guessed`;
  if (row.directoryState === "ambiguous") return "Choose the folder";
  if (row.directoryState === "unknown") return "Unknown folder";
  return imported;
}

function statusWord(row: ImportRow): string {
  switch (row.status) {
    case "new":
      return "New";
    case "imported":
      return "Imported";
    case "updated":
      return `Imported · ${row.pendingSessions} new`;
    case "undone":
      return "New · undone before";
    case "nothing":
      return "Nothing to import";
  }
}

/** The name a row is shown under: its directory, or its folder name when it has none. */
export function rowLabel(row: ImportRow, shorten: (path: string) => string): string {
  return row.directory === null ? row.sourceFolder : shorten(row.directory);
}

/** The second line of a row: counts, dates and size, with no conversation text. */
export function rowSummary(row: ImportRow): string {
  const parts: string[] = [];
  if (row.sessions.length > 0) {
    parts.push(plural(row.sessions.length, "session"));
    parts.push(dateRange(row.firstAt, row.lastAt));
    parts.push(formatBytes(row.totalBytes));
  } else if (row.importedSessions > 0) {
    parts.push(
      `${plural(row.importedSessions, "session")} imported, no longer in ${AGENT_STORE_LABEL}`,
    );
  }
  if (row.memoryNotes > 0) parts.push(`memory ${plural(row.memoryNotes, "note")}`);
  if (row.directoryState === "guess" && row.directory !== null)
    parts.push("folder guessed from its name");
  if (row.directoryState === "ambiguous")
    parts.push(`${row.candidates.length} folders match its name`);
  return parts.join(" · ");
}

/** A warning when the store's own retention is about to remove the oldest session. */
export function rowExpiryWarning(row: ImportRow): string | null {
  if (row.oldestExpiresInDays === null || row.status === "imported" || row.sessions.length === 0) {
    return null;
  }
  if (row.oldestExpiresInDays === 0)
    return `oldest session is due for removal by ${AGENT_STORE_LABEL}`;
  return `oldest session expires from ${AGENT_STORE_LABEL} in ${plural(row.oldestExpiresInDays, "day")}`;
}

function countBy(sessions: readonly SessionPlan[], keep: (plan: SessionPlan) => boolean): number {
  return sessions.filter(keep).length;
}

function actionCount(sessions: readonly SessionPlan[], action: SessionAction): number {
  return countBy(sessions, (plan) => plan.action === action);
}

/** The preview as the lines a person reads, in the four groups. */
export function previewItems(preview: ImportPreview): PreviewItem[] {
  if (preview.directory === null) {
    return [
      {
        id: "directory",
        group: "skip",
        title: "Nothing until the folder is chosen",
        detail: "choose where this project lives; no guessing where files go",
      },
    ];
  }
  return [
    ...importItems(preview),
    ...convertItems(preview),
    ...laterItems(preview),
    ...skipItems(preview),
  ];
}

function importItems(preview: ImportPreview): PreviewItem[] {
  const { sessions } = preview;
  const copied = sessions.filter(
    (plan) => plan.action !== "unchanged" && plan.action !== "conflict",
  );
  const items: PreviewItem[] = [];
  const bytes = copied.reduce(
    (sum, plan) =>
      sum + plan.main.bytes + plan.sidecars.reduce((inner, file) => inner + file.bytes, 0),
    0,
  );
  const startedAt = copied.flatMap((plan) => {
    const session = preview.row.sessions.find((each) => each.id === plan.id);
    return session?.startedAt === null || session === undefined ? [] : [session.startedAt];
  });
  const lastAt = copied.flatMap((plan) => {
    const at =
      plan.scan.lastActivityAt === null ? Number.NaN : Date.parse(plan.scan.lastActivityAt);
    return Number.isNaN(at) ? [] : [at];
  });
  const breakdown: CountedLabel[] = [
    { count: actionCount(sessions, "import"), label: "new" },
    { count: actionCount(sessions, "refresh"), label: "grown since the last import" },
    { count: actionCount(sessions, "replace"), label: "changed at the source" },
    { count: actionCount(sessions, "unchanged"), label: "already here, unchanged" },
    {
      count: countBy(copied, (plan) => plan.scan.promptImages + plan.scan.resultImages > 0),
      label: "with images",
    },
    { count: countBy(copied, (plan) => plan.scan.compacted), label: "compacted" },
    {
      count: countBy(copied, (plan) => plan.recentlyActive),
      label: `still open in ${AGENT_STORE_LABEL} (copied up to now)`,
    },
  ];
  items.push({
    id: "sessions",
    group: "import",
    title:
      copied.length === 0
        ? "No session to copy"
        : `${plural(copied.length, "session")} (${formatBytes(bytes)}), ${dateRange(
            startedAt.length > 0 ? Math.min(...startedAt) : null,
            lastAt.length > 0 ? Math.max(...lastAt) : null,
          )}`,
    detail: [
      copied.length > 0 ? "in the resume list, marked imported; continuing one makes a copy" : "",
      ...breakdown.filter((part) => part.count > 0).map((part) => `${part.count} ${part.label}`),
    ]
      .filter((part) => part.length > 0)
      .join(" · "),
  });
  const subagents = copied.reduce((sum, plan) => sum + plan.subagentTranscripts, 0);
  const toolResults = copied.reduce((sum, plan) => sum + plan.toolResultFiles, 0);
  if (subagents + toolResults > 0) {
    items.push({
      id: "sidecars",
      group: "import",
      title: `${plural(subagents, "subagent transcript")} · ${plural(toolResults, "tool-result file")}`,
      detail: "copied beside their sessions",
    });
  }
  if (preview.readOnly) {
    items.push({
      id: "read-only",
      group: "import",
      title: "Folder not found: imported as history",
      detail: "read-only until you choose where the project lives now",
    });
  }
  if (preview.goneFromSource.length > 0) {
    items.push({
      id: "gone",
      group: "import",
      title: `${plural(preview.goneFromSource.length, "session")} no longer in ${AGENT_STORE_LABEL}`,
      detail: "their copies here stay",
    });
  }
  return items;
}

function convertItems(preview: ImportPreview): PreviewItem[] {
  const scans = preview.sessions.map((plan) => plan.scan);
  const steps = scans.reduce((sum, scan) => sum + scan.reasoningSteps, 0);
  const withText = scans.reduce((sum, scan) => sum + scan.reasoningWithText, 0);
  const costs = scans.flatMap((scan) =>
    scan.reportedCostUsd === null ? [] : [scan.reportedCostUsd],
  );
  const items: PreviewItem[] = [];
  if (steps > 0) {
    items.push({
      id: "reasoning",
      group: "convert",
      title: `Reasoning: shown where ${AGENT_STORE_LABEL} stored text (${withText} of ${steps} steps)`,
      detail: "never sent to a model",
    });
  }
  items.push({
    id: "usage",
    group: "convert",
    title:
      costs.length > 0
        ? `Usage and cost: shown as reported by ${AGENT_STORE_LABEL} (${formatCost(
            costs.reduce((sum, cost) => sum + cost, 0),
          )})`
        : `Usage: shown as reported by ${AGENT_STORE_LABEL}`,
    detail: "not added to your totals",
  });
  return items;
}

function laterItems(preview: ImportPreview): PreviewItem[] {
  const { later } = preview;
  const counted: (CountedLabel & { id: string })[] = [
    { id: "memory", count: later.memoryNotes, label: "memory note" },
    { id: "hooks", count: later.hooks, label: "hook" },
    { id: "permissions", count: later.permissionRules, label: "permission rule" },
    { id: "mcp", count: later.mcpServers, label: "MCP server" },
  ];
  return counted
    .filter((item) => item.count > 0)
    .map((item) => ({
      id: item.id,
      group: "later",
      title: plural(item.count, item.label),
      detail: "counted, not imported",
    }));
}

interface CountedLabel {
  count: number;
  label: string;
}

function skipItems(preview: ImportPreview): PreviewItem[] {
  const { sessions, later } = preview;
  const scans = sessions.map((plan) => plan.scan);
  const items: PreviewItem[] = [];
  const snapshots =
    scans.reduce((sum, scan) => sum + scan.rewindSnapshots, 0) + later.rewindSnapshotFiles;
  if (snapshots > 0) {
    items.push({
      id: "rewind",
      group: "skip",
      title: `Code-rewind snapshots (${snapshots})`,
      detail: "different store; conversation rewind still works",
    });
  }
  const requests = scans.reduce((sum, scan) => sum + scan.requestRecords, 0);
  if (requests > 0) {
    items.push({
      id: "requests",
      group: "skip",
      title: `Request records inside sessions (${requests})`,
      detail: "kept in the file, never read or shared",
    });
  }
  const modes = [...new Set(scans.flatMap((scan) => scan.permissionModes))].sort();
  if (modes.length > 0) {
    items.push({
      id: "modes",
      group: "skip",
      title: `Permission mode ${modes.map((mode) => `"${mode}"`).join(", ")} on ${plural(
        countBy(sessions, (plan) => plan.scan.permissionModes.length > 0),
        "session",
      )}`,
      detail: "modes are not imported; sessions open in your current mode",
    });
  }
  const unknown = mergedUnknownKinds(sessions);
  const unknownKinds = Object.keys(unknown).sort();
  if (unknownKinds.length > 0) {
    const lines = Object.values(unknown).reduce((sum, count) => sum + count, 0);
    items.push({
      id: "unknown-kinds",
      group: "skip",
      title: `${plural(unknownKinds.length, "record kind")} this version does not know (${plural(lines, "line")})`,
      detail: `kept in the file: ${unknownKinds.join(", ")}`,
    });
  }
  const newer = scans.reduce((sum, scan) => sum + scan.newerVersionLines, 0);
  if (newer > 0) {
    items.push({
      id: "newer-version",
      group: "skip",
      title: `${plural(newer, "line")} from a newer ${AGENT_STORE_LABEL} than this version knows`,
      detail: "kept in the file; read as far as their shape is known",
    });
  }
  const incomplete = countBy(sessions, (plan) => plan.scan.incompleteTail);
  if (incomplete > 0) {
    items.push({
      id: "incomplete",
      group: "skip",
      title: `An unfinished last line in ${plural(incomplete, "session")}`,
      detail: "copied up to the last complete line",
    });
  }
  const conflicts = actionCount(sessions, "conflict");
  if (conflicts > 0) {
    items.push({
      id: "conflicts",
      group: "skip",
      title: `${plural(conflicts, "session")} whose id is already used here`,
      detail: "left untouched; nothing is overwritten",
    });
  }
  if (later.plans > 0) {
    items.push({
      id: "plans",
      group: "skip",
      title: plural(later.plans, "plan"),
      detail: "this version keeps no plan files",
    });
  }
  const links = sessions.reduce((sum, plan) => sum + plan.skippedLinks, 0);
  if (links > 0) {
    items.push({
      id: "links",
      group: "skip",
      title: plural(links, "link"),
      detail: "links are never followed or copied",
    });
  }
  return items;
}

/** Unknown kinds across sessions and their subagent transcripts, with line counts. */
export function mergedUnknownKinds(sessions: readonly SessionPlan[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const plan of sessions) {
    for (const counts of [plan.scan.unknownKinds, plan.subagentUnknownKinds]) {
      for (const [kind, count] of Object.entries(counts)) out[kind] = (out[kind] ?? 0) + count;
    }
  }
  return out;
}

function kindsLine(kinds: Readonly<Record<string, number>>): string | null {
  const names = Object.keys(kinds).sort();
  if (names.length === 0) return null;
  const listed = names.map((name) => `${name} (${plural(kinds[name] ?? 0, "line")})`).join(", ");
  return `${plural(names.length, "record kind")} not understood, kept in the files: ${listed}`;
}

/** The one line an import leaves behind, plus what it could not read. */
export function applyResultLines(result: ApplyResult, shorten: (path: string) => string): string[] {
  const copied = result.imported + result.refreshed;
  const head =
    copied === 0
      ? `Nothing new to import from ${AGENT_STORE_LABEL} for ${shorten(result.directory)}`
      : `Imported ${plural(copied, "session")} from ${AGENT_STORE_LABEL} into ${shorten(result.directory)} (${formatBytes(result.bytes)})`;
  const notes = [
    result.unchanged > 0 ? `${result.unchanged} already here` : "",
    result.conflicts > 0 ? `${result.conflicts} left untouched: id already used here` : "",
    result.readOnly ? "folder not found: read-only history until it is placed" : "",
  ].filter((note) => note.length > 0);
  const kinds = kindsLine(result.unknownKinds);
  return [
    notes.length > 0 ? `${head} · ${notes.join(" · ")}` : head,
    ...(kinds !== null ? [kinds] : []),
  ];
}

export function undoResultLines(result: UndoResult, shorten: (path: string) => string): string[] {
  if (result.sessions === 0) return [`Nothing imported for ${shorten(result.directory)}`];
  const lines = [
    `Undid the import of ${plural(result.sessions, "session")} into ${shorten(result.directory)} (${plural(result.removedFiles, "file")} removed)`,
  ];
  if (result.keptFiles.length > 0) {
    lines.push(
      `${plural(result.keptFiles.length, "file")} changed since the import kept: ${result.keptFiles.join(", ")}`,
    );
  }
  if (result.continuations > 0) {
    const verb = result.continuations === 1 ? "stays" : "stay";
    lines.push(`${plural(result.continuations, "session")} continued from the import ${verb}`);
  }
  return lines;
}

export function relocateResultLine(
  result: RelocateResult,
  shorten: (path: string) => string,
): string {
  return `Moved ${plural(result.sessions, "imported session")} from ${shorten(result.from)} to ${shorten(result.to)}`;
}
