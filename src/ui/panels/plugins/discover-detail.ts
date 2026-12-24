import type { PluginInstallScope } from "@/engine/plugins/installations.ts";
import { sharedGraphemeSegmenter } from "@/kernel/std/intl.ts";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { renderPanelRowLine } from "@/ui/chrome/string-view-panel.ts";
import { MENU_ROW_WIDTH, type PanelDetailView } from "@/ui/panels/plugins/chrome.ts";
import type { DiscoverItem } from "@/ui/panels/plugins/types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

/** Scopes an install can be made in, in the order the detail view offers them. */
export const INSTALL_SCOPES: readonly PluginInstallScope[] = ["user", "project", "local"];

const DISCOVER_DESCRIPTION_WIDTH = 60;
const ENTRY_DATE_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const TRUST_WARNING =
  "Make sure you trust a plugin before installing, updating, or using it. otherside does not control what MCP servers, files, or other software are included in plugins and cannot verify that they will work as intended or that they won't change. See each plugin's homepage for more information.";
/** The warning glyph and its gap; continuation rows hang under the text after it. */
const TRUST_MARK = `${Glyph.warning} `;

export function formatEntryDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return `${ENTRY_DATE_MONTHS[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
}

export function formatInstallCount(count: number): string {
  if (count >= 1_000_000) return `${Math.round(count / 100_000) / 10}M`;
  if (count >= 1_000) return `${Math.round(count / 100) / 10}K`;
  return String(count);
}

/** Clip a catalogue description to one row, counting grapheme width rather than code units. */
export function truncateDiscoverDescription(
  description: string,
  width: number = DISCOVER_DESCRIPTION_WIDTH,
): string {
  if (stringWidth(description) <= width) return description;
  const ellipsis = "…";
  const contentWidth = Math.max(0, width - stringWidth(ellipsis));
  let used = 0;
  let truncated = "";
  for (const { segment } of sharedGraphemeSegmenter().segment(description)) {
    const segmentWidth = stringWidth(segment);
    if (used + segmentWidth > contentWidth) break;
    truncated += segment;
    used += segmentWidth;
  }
  return `${truncated}${ellipsis}`;
}

/** The trust warning: the glyph in the brand hue, the text muted and hanging under itself. */
function trustWarningLines(contentWidth: number): string[] {
  const indent = stringWidth(TRUST_MARK);
  const rows = wrapProse(TRUST_WARNING, Math.max(1, contentWidth - indent));
  return rows.map((row, index) => {
    const text = renderTextWithStyles(row, { color: Color.muted, italic: true });
    if (index > 0) return " ".repeat(indent) + text;
    return renderTextWithStyles(TRUST_MARK, { color: Color.brand }) + text;
  });
}

/** What the detail of a catalogue entry offers, in the order it lists them. */
export type DiscoverDetailOption =
  | { kind: "install"; scope: PluginInstallScope }
  | { kind: "homepage"; url: string }
  | { kind: "back" };

export function discoverDetailOptions(item: DiscoverItem): DiscoverDetailOption[] {
  const options: DiscoverDetailOption[] = INSTALL_SCOPES.map((scope) => ({
    kind: "install",
    scope,
  }));
  if (item.entry.homepage) options.push({ kind: "homepage", url: item.entry.homepage });
  options.push({ kind: "back" });
  return options;
}

function discoverOptionLabel(option: DiscoverDetailOption): string {
  if (option.kind === "install") return scopeLabel(option.scope);
  if (option.kind === "homepage") return "Open homepage";
  return "Back to plugin list";
}

/** Install-scope labels, worded as what the choice means for who else gets the plugin. */
function scopeLabel(scope: PluginInstallScope): string {
  if (scope === "user") return "Install for you (user scope)";
  if (scope === "project")
    return "Install for all collaborators on this repository (project scope)";
  return "Install for you, in this repo only (local scope)";
}

/**
 * One catalogue entry before it is installed. Components are not listed because nothing
 * has been fetched yet — they are only known once the plugin is on disk.
 */
export function discoverDetailView(input: {
  item: DiscoverItem;
  contentWidth: number;
  optionIndex: number;
  installing?: boolean;
  installError?: string | null;
}): PanelDetailView {
  const { item, contentWidth, optionIndex } = input;
  const body: string[] = [];
  body.push(renderTextWithStyles(item.entry.name, { color: Color.textStrong, bold: true }));
  body.push(renderTextWithStyles(`from ${item.marketplace}`, { color: Color.muted }));
  if (item.entry.version) {
    body.push(renderTextWithStyles(`Version: ${item.entry.version}`, { color: Color.muted }));
  }
  if (item.entry.lastUpdated) {
    body.push(
      renderTextWithStyles(`Last updated: ${formatEntryDate(item.entry.lastUpdated)}`, {
        color: Color.muted,
      }),
    );
  }
  if (item.entry.description) {
    body.push("");
    for (const line of wrapProse(item.entry.description, contentWidth)) {
      body.push(renderTextWithStyles(line, { color: Color.text }));
    }
  }
  if (item.entry.author) {
    body.push("", renderTextWithStyles(`By: ${item.entry.author}`, { color: Color.muted }));
  }
  body.push("");
  body.push(renderTextWithStyles("Will install:", { bold: true }));
  body.push(
    renderTextWithStyles("· Components will be discovered at installation", {
      color: Color.muted,
    }),
  );
  body.push("");
  body.push(...trustWarningLines(contentWidth));
  body.push("");
  if (input.installError) {
    for (const row of wrapProse(input.installError, contentWidth)) {
      body.push(renderTextWithStyles(row, { color: Color.error }));
    }
    body.push("");
  }

  const options = discoverDetailOptions(item);
  for (let index = 0; index < options.length; index++) {
    const option = options[index]!;
    const label =
      option.kind === "install" && input.installing ? "Installing…" : discoverOptionLabel(option);
    body.push(
      renderPanelRowLine({ label, selected: index === optionIndex }, contentWidth, MENU_ROW_WIDTH),
    );
  }

  return {
    body,
    ownsBusy: input.installing === true,
    subtitle: "Plugin details",
    footerHints: [
      ["Enter", "to select"],
      ["Esc", "to go back"],
    ],
  };
}
