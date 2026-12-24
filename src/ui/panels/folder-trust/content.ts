import { isAbsolute, relative } from "node:path";
import type { HeldItem } from "@/engine/folder-trust/held-content.ts";

/** Starting a session in the folder, or moving a running one into it with /cd. */
export type FolderTrustSituation = "start" | "move";

/** One line of what the folder would apply once trusted; `list` continues it on its own row. */
export interface HeldWarning {
  text: string;
  list?: string;
}

/** What the prompt says, per situation, around the folder's path. */
export interface FolderTrustWording {
  title: string;
  paragraphs: readonly string[];
  refuse: string;
  accept: string;
  warningsClose: string;
}

export const FOLDER_TRUST_WORDING: Readonly<Record<FolderTrustSituation, FolderTrustWording>> = {
  start: {
    title: "Accessing workspace:",
    paragraphs: [
      "Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not, take a moment to review what's in this folder first.",
      "Otherside'll be able to read, edit, and execute files here.",
    ],
    refuse: "No, exit",
    accept: "Yes, I trust this folder",
    warningsClose: "These will apply without asking. Only proceed if you trust this configuration.",
  },
  move: {
    title: "Moving to a new directory:",
    paragraphs: [
      "This session hasn't worked here before. Is this a directory you created or one you trust?",
      "Otherside'll be able to read, edit, and execute files here.",
    ],
    refuse: "No, stay put",
    accept: "Yes, move here",
    warningsClose:
      "These will apply to this session as soon as you move. Only proceed if you trust this configuration.",
  },
};

const RULES_LISTED = 8;
const FOLDERS_LISTED = 6;
const SHOWN_ENTRY_MAX = 60;
const UNPRINTABLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu;
/** Tools whose rules name a narrow action; their rules are listed before the others. */
const NARROW_RULE_TOOLS = new Set([
  "Bash",
  "PowerShell",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "WebFetch",
  "WebSearch",
]);

/**
 * The warnings the prompt lists for what `folder`'s own files would apply once
 * trusted: the allow rules and the extra folders, and on a move the hooks too.
 */
export function heldWarnings(
  folder: string,
  items: readonly HeldItem[],
  situation: FolderTrustSituation,
): HeldWarning[] {
  const rules = items.filter((item) => item.kind === "allow_rule");
  const folders = items.filter((item) => item.kind === "extra_folder");
  const hooks = items.filter((item) => item.kind === "hook");
  const place = situation === "start" ? "This folder" : "This directory";
  const warnings: HeldWarning[] = [];
  if (rules.length > 0) {
    warnings.push({
      text: `${place} pre-approves ${rules.length} ${rules.length === 1 ? "tool permission" : "tool permissions"} in ${filesOf(folder, rules)}:`,
      list: listWithAnd(
        shownEntries(
          stableSort(
            rules.map((item) => item.rule),
            ruleRank,
          ),
        ),
        RULES_LISTED,
      ),
    });
  }
  if (folders.length > 0) {
    const count = folders.length;
    const text =
      situation === "start"
        ? `${place} adds ${count} ${count === 1 ? "directory" : "directories"} to the workspace in ${filesOf(folder, folders)}:`
        : `${place} grants access to ${count} additional ${count === 1 ? "directory" : "directories"} in ${filesOf(folder, folders)}:`;
    warnings.push({
      text,
      list: listWithAnd(
        stableSort(shownEntries(folders.map((item) => item.folder)), folderRank),
        FOLDERS_LISTED,
      ),
    });
  }
  if (situation === "move" && hooks.length > 0) {
    warnings.push({
      text: `${place} configures hooks that run commands, declared in ${filesOf(folder, hooks)}`,
    });
  }
  return warnings;
}

/** "a", "a and b", "a, b, and c"; past `limit`, the first `limit` and how many more. */
export function listWithAnd(entries: readonly string[], limit: number): string {
  if (entries.length > limit) {
    const shown = entries.slice(0, limit);
    const more = `${entries.length - limit} more`;
    return shown.length === 1 ? `${shown[0]} and ${more}` : `${shown.join(", ")}, and ${more}`;
  }
  if (entries.length <= 2) return entries.join(" and ");
  return `${entries.slice(0, -1).join(", ")}, and ${entries.at(-1)}`;
}

function filesOf(folder: string, items: readonly HeldItem[]): string {
  const files = [...new Set(items.map((item) => relative(folder, item.path)))];
  return listWithAnd(files, files.length);
}

function shownEntries(values: readonly string[]): string[] {
  const shown = values.map((value) => {
    const clean = value.replace(UNPRINTABLE, "").trim();
    const chars = [...clean];
    return chars.length > SHOWN_ENTRY_MAX ? `${chars.slice(0, SHOWN_ENTRY_MAX).join("")}…` : clean;
  });
  return [...new Set(shown.filter((value) => value.length > 0))];
}

function stableSort(values: readonly string[], rank: (value: string) => number): string[] {
  return values
    .map((value, index) => ({ value, index, rank: rank(value) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.value);
}

/** Rules of narrow tools first, a tool's whole-tool rule before its scoped ones. */
function ruleRank(rule: string): number {
  const open = rule.indexOf("(");
  const tool = open < 0 ? rule : rule.slice(0, open);
  const scoped = open >= 0 ? 1 : 0;
  const narrow = NARROW_RULE_TOOLS.has(tool) || tool.startsWith("mcp__");
  return (narrow ? 0 : 2) + scoped;
}

/** Absolute and home-relative folders first, then those reaching outside, then the rest. */
function folderRank(folder: string): number {
  if (isAbsolute(folder) || folder.startsWith("~")) return 0;
  return folder.includes("..") ? 1 : 2;
}
