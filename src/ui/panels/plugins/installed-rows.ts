import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import type { PluginNameOwner } from "@/engine/plugins/part-names.ts";
import type { SkillState } from "@/kernel/config/config.ts";
import type { McpConnectionStatus } from "@/kernel/mcp/client/registry.ts";
import { pluralize } from "@/kernel/std/text/pluralize.ts";
import { truncateEllipsis } from "@/kernel/std/text/text.ts";
import { cellClip } from "@/terminal-runtime/text/cell-clip.ts";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { formatHint, hintFor } from "@/ui/chrome/panel-hints.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

// Unified installed-list model: plugins (with indented child MCP rows),
// standalone MCP servers, and standalone skills share one sectioned list.
export type InstalledItem =
  | {
      type: "plugin";
      id: string;
      plugin: LoadedPlugin;
      name: string;
      marketplace: string;
      scope: string;
      isEnabled: boolean;
      appliedEnabled: boolean;
      errorCount: number;
      unusedDays?: number;
      activity?: { skillCount: number; totalCount: number };
      overriddenBy?: PluginNameOwner;
    }
  | {
      type: "failed-plugin";
      id: string;
      name: string;
      marketplace: string;
      scope: string;
      errorCount: number;
    }
  | {
      type: "mcp";
      id: string;
      name: string;
      scope: string;
      status: McpConnectionStatus | "disabled" | "overridden";
      indented: boolean;
      parentId?: string;
      overriddenBy?: PluginNameOwner;
    }
  | {
      type: "skill";
      id: string;
      name: string;
      description: string;
      whenToUse: string;
      skillRoot?: string;
      scope: "skills";
      sourceLabel: string;
      state: SkillState;
      authorLocked: boolean;
      tokenEstimate: number;
      usage?: { count: number; daysSinceUse: number };
    };

export type InstalledSection = "attention" | "favorites" | "disused" | "main" | "disabled";

export type InstalledRow =
  | { kind: "spacer"; id: string }
  | {
      kind: "section";
      id: string;
      section: "attention" | "favorites" | "disused";
      /** Servers the heading asks to sign in, when signing in is all that needs attention. */
      signInCount?: number;
    }
  | { kind: "scope"; id: string; scope: string }
  | { kind: "fold"; id: string; disabledCount: number }
  | {
      kind: "item";
      id: string;
      section: InstalledSection;
      item: InstalledItem;
      /** Its state is told by the heading above, so only the cursor's row repeats it. */
      statusHoisted?: boolean;
    };

const SCOPE_RANK: Record<string, number> = {
  project: 0,
  local: 1,
  user: 2,
  enterprise: 3,
  managed: 4,
  dynamic: 5,
  builtin: 6,
  skills: 7,
};

export function installedScopeLabel(scope: string): string {
  switch (scope) {
    case "project":
      return "Project";
    case "local":
      return "Local";
    case "user":
      return "User";
    case "enterprise":
      return "Enterprise";
    case "managed":
      return "Managed";
    case "builtin":
    case "dynamic":
      return "Built-in";
    case "skills":
      return "Skills";
    default:
      return scope;
  }
}

function needsAttention(item: InstalledItem): boolean {
  switch (item.type) {
    case "plugin":
      return item.isEnabled && item.errorCount > 0;
    case "failed-plugin":
      return true;
    case "mcp":
      return item.status === "needs-auth" || item.status === "failed";
    case "skill":
      return false;
  }
}

function isDisabledItem(item: InstalledItem): boolean {
  return (
    (item.type === "plugin" && !item.isEnabled) ||
    (item.type === "mcp" && item.status === "disabled") ||
    (item.type === "skill" && item.state === "off")
  );
}

export interface BuildInstalledRowsOptions {
  favoriteIds: ReadonlySet<string>;
  disusedDays: ReadonlyMap<string, number>;
  showDisabled: boolean;
  keepInPlaceIds?: ReadonlySet<string>;
}

export function isSelectableInstalledRow(row: InstalledRow): boolean {
  return row.kind === "item" || row.kind === "fold";
}

/** Nearest selectable row index from `from` in `direction`, or -1 when none remains. */
export function findSelectableInstalledRow(
  rows: readonly InstalledRow[],
  from: number,
  direction: 1 | -1,
): number {
  const start = direction === -1 ? Math.min(from, rows.length - 1) : from;
  for (let index = start; index >= 0 && index < rows.length; index += direction) {
    if (isSelectableInstalledRow(rows[index]!)) return index;
  }
  return -1;
}

// An indented child MCP that lost its parent context (section change or a
// filtered-away plugin) renders as a top-level row.
function demoteIndentedMcp(item: Extract<InstalledItem, { type: "mcp" }>): typeof item {
  const { parentId: _dropped, ...rest } = item;
  return { ...rest, indented: false };
}

export function buildInstalledRows(
  items: readonly InstalledItem[],
  options: BuildInstalledRowsOptions,
): InstalledRow[] {
  const rows: InstalledRow[] = [];
  let previous: { section: InstalledSection; item: InstalledItem } | null = null;

  const pushRow = (section: InstalledSection, item: InstalledItem): void => {
    const sectionChanged = previous?.section !== section;
    if (sectionChanged) {
      if (rows.length > 0 && rows.at(-1)?.kind !== "fold") {
        rows.push({ kind: "spacer", id: `spacer:${rows.length}` });
      }
      if (section === "attention" || section === "favorites" || section === "disused") {
        rows.push({ kind: "section", id: `section:${section}`, section });
      }
    }
    if (
      (section === "main" || section === "disabled") &&
      (sectionChanged || previous?.item.scope !== item.scope)
    ) {
      if (!sectionChanged) rows.push({ kind: "spacer", id: `spacer:${rows.length}` });
      rows.push({ kind: "scope", id: `scope:${rows.length}`, scope: item.scope });
    }
    const staysIndented =
      !sectionChanged &&
      item.type === "mcp" &&
      item.parentId !== undefined &&
      ((previous?.item.type === "plugin" && previous.item.id === item.parentId) ||
        (previous?.item.type === "mcp" &&
          previous.item.indented &&
          previous.item.parentId === item.parentId));
    const finalItem =
      item.type === "mcp" && item.indented && !staysIndented ? demoteIndentedMcp(item) : item;
    rows.push({ kind: "item", id: `${section}:${item.id}`, section, item: finalItem });
    previous = { section, item: finalItem };
  };

  const claimed = new Set<string>();
  for (const item of items) {
    if (needsAttention(item)) {
      pushRow("attention", item);
      claimed.add(item.id);
    }
  }
  hoistSignIn(rows);
  for (const item of items) {
    if (options.favoriteIds.has(item.id) && !claimed.has(item.id)) {
      pushRow("favorites", item);
      claimed.add(item.id);
    }
  }
  if (options.disusedDays.size > 0) {
    for (const item of items) {
      if (
        item.type === "plugin" &&
        item.isEnabled &&
        options.disusedDays.has(item.id) &&
        !claimed.has(item.id)
      ) {
        pushRow("disused", { ...item, unusedDays: options.disusedDays.get(item.id)! });
        claimed.add(item.id);
      }
    }
  }
  const isFolded = (item: InstalledItem): boolean =>
    isDisabledItem(item) && !options.keepInPlaceIds?.has(item.id);
  for (const item of items) {
    if (!isFolded(item) && !claimed.has(item.id)) pushRow("main", item);
  }
  const folded = items.filter(isFolded);
  if (folded.length > 0) {
    if (rows.length > 0) rows.push({ kind: "spacer", id: `spacer:${rows.length}` });
    rows.push({ kind: "fold", id: "section:disabled", disabledCount: folded.length });
    if (options.showDisabled) {
      for (const item of folded) pushRow("disabled", item);
    }
  }
  return rows;
}

/**
 * When every row needing attention only waits for a sign-in, the heading says so
 * once — how many, and the key that starts one — instead of each row repeating it.
 */
function hoistSignIn(rows: InstalledRow[]): void {
  const attention = rows.filter(
    (row): row is Extract<InstalledRow, { kind: "item" }> =>
      row.kind === "item" && row.section === "attention",
  );
  const waiting = attention.every(
    (row) => row.item.type === "mcp" && row.item.status === "needs-auth",
  );
  if (attention.length === 0 || !waiting) return;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    if (row.kind === "section" && row.section === "attention") {
      rows[index] = { ...row, signInCount: attention.length };
    } else if (row.kind === "item" && row.section === "attention") {
      rows[index] = { ...row, statusHoisted: true };
    }
  }
}

// Groups items into scope buckets ordered by scope rank; within a bucket,
// plugin clusters (plugin plus its indented MCP children, sorted by plugin
// name) come first, then standalone MCPs and skills, each alphabetical.
export function sortInstalledItems(items: readonly InstalledItem[]): InstalledItem[] {
  const byScope = new Map<string, InstalledItem[]>();
  for (const item of items) {
    const bucket = byScope.get(item.scope) ?? [];
    bucket.push(item);
    byScope.set(item.scope, bucket);
  }
  const out: InstalledItem[] = [];
  const scopes = [...byScope.keys()].sort(
    (a, b) => (SCOPE_RANK[a] ?? 99) - (SCOPE_RANK[b] ?? 99) || a.localeCompare(b),
  );
  for (const scope of scopes) {
    const bucket = byScope.get(scope)!;
    const clusters: InstalledItem[][] = [];
    const mcps: InstalledItem[] = [];
    const skills: InstalledItem[] = [];
    let index = 0;
    while (index < bucket.length) {
      const item = bucket[index]!;
      if (item.type === "plugin" || item.type === "failed-plugin") {
        const cluster: InstalledItem[] = [item];
        index += 1;
        let next = bucket[index];
        while (next?.type === "mcp" && next.indented) {
          cluster.push(next);
          index += 1;
          next = bucket[index];
        }
        clusters.push(cluster);
      } else if (item.type === "mcp") {
        mcps.push(item);
        index += 1;
      } else {
        skills.push(item);
        index += 1;
      }
    }
    clusters.sort((a, b) => a[0]!.name.localeCompare(b[0]!.name));
    mcps.sort((a, b) => a.name.localeCompare(b.name));
    skills.sort((a, b) => a.name.localeCompare(b.name));
    for (const cluster of clusters) out.push(...cluster);
    out.push(...mcps, ...skills);
  }
  return out;
}

export function filterInstalledItems(
  items: readonly InstalledItem[],
  query: string,
): InstalledItem[] {
  const q = query.trim().toLowerCase();
  if (q === "") return [...items];
  return items.filter((item) => {
    if (item.name.toLowerCase().includes(q)) return true;
    if (
      item.type === "plugin" &&
      (item.plugin.manifest.description ?? "").toLowerCase().includes(q)
    )
      return true;
    if (item.type === "skill" && item.description.toLowerCase().includes(q)) return true;
    if (item.type === "mcp" && item.name.toLowerCase().includes(q)) return true;
    return false;
  });
}

interface InstalledStatus {
  glyph: string;
  label: string;
  color: typeof Color.muted;
  /** A row in its ordinary state says nothing after its type. */
  isDefault?: boolean;
  /** What the row says in place of its label, when that is an instruction. */
  hint?: string;
}

/** One fact after the type column; a toned fact keeps its hue under or away from the cursor. */
interface InstalledFact {
  text: string;
  color?: typeof Color.muted;
}

interface InstalledLine {
  name: string;
  type: "Plugin" | "MCP" | "Skill";
  status: InstalledStatus;
  selected: boolean;
  columns: InstalledColumns;
  indented?: boolean;
  facts?: readonly InstalledFact[];
  statusHoisted?: boolean;
}

/** The widths an installed row lays out to, shared by every row of one list. */
export interface InstalledColumns {
  contentWidth: number;
  nameWidth: number;
}

/** The name column's width, before a narrow frame takes some back. */
const NAME_COLUMN_WIDTH = 26;
/** What a row spends outside the name column: cursor, glyph, the type column and gaps. */
const ROW_FIXED_COLUMNS = 32;
const TYPE_COLUMN_WIDTH = 6;
const COLUMN_GAP = "  ";
const CHILD_BRANCH = "└ ";
/** Headings and the disabled fold sit under the rows' status glyphs. */
const HEADING_INDENT = "  ";

/**
 * The name column: one width for every row, so types and states line up down the
 * list, given back column by column on a frame too narrow to hold it. A longer
 * name is cut rather than pushing its row out of line.
 */
export function installedColumns(contentWidth: number): InstalledColumns {
  const room = Math.max(1, contentWidth - ROW_FIXED_COLUMNS);
  return { contentWidth, nameWidth: Math.min(NAME_COLUMN_WIDTH, room) };
}

/**
 * `❯ ✔ name   Type    status · facts`: the status glyph leads, the name and the type
 * each hold a column, and only a row out of its ordinary state names that state.
 */
function columnInstalledLine(input: InstalledLine): string {
  const { selected, status } = input;
  const idle = (text: string) => renderTextWithStyles(text, selected ? {} : { color: Color.muted });
  const marker = selected
    ? renderTextWithStyles(Glyph.chevron, { color: Color.panelAccent })
    : "  ";
  const glyph = renderTextWithStyles(status.glyph, { color: status.color });
  const branch = input.indented ? CHILD_BRANCH : "";
  const name = truncateEllipsis(
    input.name,
    Math.max(1, input.columns.nameWidth - stringWidth(branch)),
  );
  const nameCell =
    (branch ? idle(branch) : "") +
    renderTextWithStyles(name, selected ? { color: Color.panelAccent } : {}) +
    " ".repeat(Math.max(0, input.columns.nameWidth - stringWidth(branch + name)));
  const quiet = status.isDefault === true || (input.statusHoisted === true && !selected);
  const said = quiet ? [] : [status.hint ?? status.label];
  const facts = (input.facts ?? []).map((fact) =>
    fact.color ? renderTextWithStyles(fact.text, { color: fact.color }) : idle(fact.text),
  );
  const tail = [...said, ...facts].join(idle(Glyph.divider));
  const type = renderTextWithStyles(tail ? input.type.padEnd(TYPE_COLUMN_WIDTH) : input.type, {
    color: Color.muted,
  });
  return cellClip(
    `${marker}${glyph} ${nameCell}${COLUMN_GAP}${type}${tail ? COLUMN_GAP + tail : ""}`,
    input.columns.contentWidth,
  );
}

function overriddenStatus(owner: PluginNameOwner | undefined): InstalledStatus {
  const label = owner ? `Overridden by ${owner.plugin} from ${owner.marketplace}` : "Overridden";
  return { glyph: Glyph.circleLarge, color: Color.muted, label };
}

function pluginStatus(item: Extract<InstalledItem, { type: "plugin" }>): InstalledStatus {
  if (item.isEnabled !== item.appliedEnabled) {
    return {
      glyph: "→",
      color: Color.panelAccent,
      label: item.isEnabled ? "will enable" : "will disable",
    };
  }
  if (item.errorCount > 0) {
    return {
      glyph: "✘",
      color: Color.error,
      label: `${item.errorCount} ${pluralize(item.errorCount, "error")}`,
    };
  }
  if (!item.isEnabled) return { glyph: Glyph.circleLarge, color: Color.muted, label: "disabled" };
  if (item.overriddenBy) return overriddenStatus(item.overriddenBy);
  return { glyph: Glyph.check, color: Color.success, label: "enabled", isDefault: true };
}

function mcpStatus(item: Extract<InstalledItem, { type: "mcp" }>): InstalledStatus {
  if (item.status === "connected") {
    return { glyph: Glyph.check, color: Color.success, label: "connected", isDefault: true };
  }
  if (item.status === "disabled") {
    return { glyph: Glyph.circleLarge, color: Color.muted, label: "disabled" };
  }
  if (item.status === "overridden") return overriddenStatus(item.overriddenBy);
  if (item.status === "pending") {
    return { glyph: Glyph.circleLarge, color: Color.muted, label: "connecting…" };
  }
  if (item.status === "needs-auth") {
    return {
      glyph: Glyph.warning,
      color: Color.warning,
      label: "needs sign-in",
      hint: formatHint(hintFor("authenticate")),
    };
  }
  return { glyph: "✘", color: Color.error, label: "failed" };
}

function skillStatus(item: Extract<InstalledItem, { type: "skill" }>): InstalledStatus {
  if (item.state === "on") {
    return { glyph: Glyph.check, color: Color.success, label: "on", isDefault: !item.authorLocked };
  }
  if (item.state === "name-only") {
    return { glyph: Glyph.bulletFilled, color: Color.muted, label: "name-only" };
  }
  if (item.state === "user-invocable-only") {
    return { glyph: Glyph.circleLarge, color: Color.warning, label: "user-only" };
  }
  return { glyph: "✘", color: Color.error, label: "off" };
}

/**
 * One row of the installed list, drawn. Which glyph and status text a row carries is
 * decided here and nowhere else: a plugin reads pending / errored / disabled / enabled,
 * an MCP server reads its connection state, and a skill reads its state plus how much
 * context it costs and how recently it earned it.
 */
export function renderInstalledRowLines(
  row: InstalledRow,
  selected: boolean,
  showDisabled: boolean,
  columns: InstalledColumns,
): string[] {
  if (row.kind === "spacer") return [""];
  if (row.kind === "section") {
    const label =
      row.section === "attention"
        ? "Needs attention"
        : row.section === "disused"
          ? "Not used recently"
          : "Favorites";
    const signIn =
      row.signInCount === undefined
        ? ""
        : renderTextWithStyles(
            `${Glyph.divider}${row.signInCount} to sign in${Glyph.divider}${formatHint(hintFor("authenticate"))}`,
            { color: Color.warning },
          );
    return [
      HEADING_INDENT +
        renderTextWithStyles(label, {
          bold: true,
          color: row.section === "attention" ? Color.warning : Color.muted,
        }) +
        signIn,
    ];
  }
  if (row.kind === "scope") {
    return [
      HEADING_INDENT +
        renderTextWithStyles(installedScopeLabel(row.scope), { bold: true, color: Color.muted }),
    ];
  }
  if (row.kind === "fold") {
    const arrow = showDisabled ? Glyph.arrowDown : Glyph.arrowRight;
    const focus = selected ? { color: Color.panelAccent } : {};
    return [
      HEADING_INDENT +
        renderTextWithStyles(`${selected ? Glyph.chevron : "  "}${arrow} Show disabled `, focus) +
        renderTextWithStyles(`(${row.disabledCount})`, { color: Color.muted }),
    ];
  }

  const item = row.item;
  if (item.type === "plugin") {
    const facts: InstalledFact[] = [{ text: item.marketplace }];
    if (item.activity !== undefined && item.activity.skillCount > 0) {
      facts.push({
        text: `${item.activity.skillCount} ${pluralize(item.activity.skillCount, "skill")}`,
      });
      if (item.activity.totalCount > 0) {
        facts.push({
          text: `${item.activity.totalCount} ${pluralize(item.activity.totalCount, "use")}`,
        });
      }
    }
    if (item.unusedDays !== undefined) {
      facts.push({ text: `not used in ${item.unusedDays} ${pluralize(item.unusedDays, "day")}` });
    }
    return [
      columnInstalledLine({
        name: item.name,
        type: "Plugin",
        status: pluginStatus(item),
        facts,
        selected,
        columns,
      }),
    ];
  }
  if (item.type === "failed-plugin") {
    return [
      columnInstalledLine({
        name: item.name,
        type: "Plugin",
        status: { glyph: Glyph.cross, color: Color.error, label: "failed to load" },
        facts: [
          { text: `${item.errorCount} ${pluralize(item.errorCount, "error")}` },
          { text: item.marketplace },
        ],
        selected,
        columns,
      }),
    ];
  }
  if (item.type === "mcp") {
    return [
      columnInstalledLine({
        name: item.name,
        type: "MCP",
        status: mcpStatus(item),
        indented: item.indented,
        statusHoisted: row.statusHoisted === true,
        selected,
        columns,
      }),
    ];
  }

  const usage: InstalledFact = item.usage
    ? {
        text: `${item.usage.count}× ${item.usage.daysSinceUse === 0 ? "today" : `${item.usage.daysSinceUse}d`}`,
      }
    : { text: "never used", color: Color.warning };
  return [
    columnInstalledLine({
      name: item.name,
      type: "Skill",
      status: skillStatus(item),
      facts: [{ text: item.sourceLabel }, { text: `~${item.tokenEstimate} tok` }, usage],
      selected,
      columns,
    }),
  ];
}
