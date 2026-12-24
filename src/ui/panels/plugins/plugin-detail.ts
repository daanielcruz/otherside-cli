import { resolve } from "node:path";
import { findPluginInstallation, type PluginInstallation } from "@/engine/plugins/installations.ts";
import { type LoadedPlugin, resolvePluginComponents } from "@/engine/plugins/loader.ts";
import { listMarketplacePlugins } from "@/engine/plugins/marketplace.ts";
import { listPluginMcpServers } from "@/engine/plugins/mcp.ts";
import { pluginOverriddenBy, pluginPartName } from "@/engine/plugins/part-names.ts";
import * as plugins from "@/engine/plugins/registry.ts";
import { pluginDaysSinceUse } from "@/engine/plugins/usage.ts";
import type { TerminalColor } from "@/terminal-runtime";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { renderPanelRowLine } from "@/ui/chrome/string-view-panel.ts";
import {
  FAILED_DETAILS_HINTS,
  INSTALLED_DETAILS_HINTS,
  MENU_ROW_WIDTH,
  type PanelDetailView,
} from "@/ui/panels/plugins/chrome.ts";
import type { PanelNotice } from "@/ui/panels/plugins/panel-state.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

export interface InstalledDetailsAction {
  id: string;
  label: string;
}

/**
 * What the drill-down offers for one installed plugin. Update and uninstall only appear
 * for a plugin we installed and still track — one loaded off disk has no installation
 * record to act on.
 */
export function installedDetailActions(
  plugin: LoadedPlugin,
  favorites: ReadonlySet<string>,
): InstalledDetailsAction[] {
  const pluginId = plugins.pluginIdForPlugin(plugin);
  const enabled = plugins.isEnabledSetting(pluginId);
  const installation = findPluginInstallation(pluginId);
  const actions: InstalledDetailsAction[] = [
    { id: "toggle", label: enabled ? "Disable plugin" : "Enable plugin" },
    {
      id: "favorite",
      label: favorites.has(pluginId) ? "Remove from favorites" : "Add to favorites",
    },
  ];
  if (installation) {
    actions.push({ id: "mark-update", label: "Mark for update" });
    actions.push({ id: "update", label: "Update now" });
    actions.push({ id: "uninstall", label: "Uninstall" });
  }
  if (pluginHomepage(plugin)) actions.push({ id: "homepage", label: "Open homepage" });
  if (plugin.manifest.repository) actions.push({ id: "repository", label: "View repository" });
  actions.push({ id: "back", label: "Back to plugin list" });
  return actions;
}

/**
 * Where a plugin's homepage is: its own manifest, else the marketplace entry it was
 * installed from, which is where a catalogue usually records it.
 */
export function pluginHomepage(plugin: LoadedPlugin): string | undefined {
  if (plugin.manifest.homepage) return plugin.manifest.homepage;
  const installation = findPluginInstallation(plugins.pluginIdForPlugin(plugin));
  if (!installation) return undefined;
  return listMarketplacePlugins(installation.marketplace).find(
    (entry) => entry.name === plugin.manifest.name,
  )?.homepage;
}

/**
 * What an action row is worth reading as, cursor or no cursor: removal is
 * destructive and reads red, an update is the offer being made and reads in the
 * focus hue. Everything else takes the row's default text colour.
 */
function actionTone(actionId: string): TerminalColor | undefined {
  if (actionId === "uninstall") return Color.error;
  if (actionId === "update") return Color.panelAccent;
  return undefined;
}

/** One installed plugin: where it came from, what it contributed, and what it offers. */
export function pluginDetailView(input: {
  plugin: LoadedPlugin;
  contentWidth: number;
  actions: readonly InstalledDetailsAction[];
  actionIndex: number;
  notice: PanelNotice | null;
}): PanelDetailView {
  const { plugin, contentWidth, actions, actionIndex, notice } = input;
  const identity = plugins.pluginIdForPlugin(plugin);
  const installation = findPluginInstallation(identity);
  const enabled = plugins.isEnabledSetting(identity);
  const marketplace = installation?.marketplace ?? plugin.source;
  const components = resolvePluginComponents(plugin);
  const partNames = (parts: readonly string[]): string[] =>
    parts.map((part) => pluginPartName(identity, part).name);
  const mcpServerNames = listPluginMcpServers()
    .filter((server) => server.pluginId === identity)
    .map((server) => server.name);
  const overriddenBy = pluginOverriddenBy(identity);
  const lastUsed = pluginDaysSinceUse(identity);

  const body: string[] = [];
  body.push(renderTextWithStyles(`${plugin.manifest.name} @ ${marketplace}`, { bold: true }));
  body.push(factLine("Scope", installation?.scope ?? "user"));
  const version = versionValue(plugin, installation);
  if (version) body.push(factLine("Version", version));
  if (plugin.manifest.description) {
    body.push(renderTextWithStyles(plugin.manifest.description, { color: Color.text }));
  }
  body.push("");
  if (plugin.manifest.author?.name) body.push(factLine("Author", plugin.manifest.author.name));
  let status = enabled ? "Enabled" : "Disabled";
  if (lastUsed !== undefined) {
    status +=
      lastUsed === 0
        ? " · Last used: today"
        : ` · Last used: ${lastUsed} ${lastUsed === 1 ? "day" : "days"} ago`;
  }
  body.push(factLine("Status", status, enabled ? Color.success : Color.warning));
  if (overriddenBy) {
    body.push(
      factLine("Names", `Overridden by ${overriddenBy.plugin} from ${overriddenBy.marketplace}`),
    );
  }
  body.push("");

  const componentGroups = [
    { label: "Commands", names: partNames(components.commands.map((command) => command.name)) },
    { label: "Agents", names: partNames(components.agents.map((agent) => agent.id)) },
    { label: "Skills", names: partNames(components.skills.map((skill) => skill.name)) },
    { label: "Hooks", names: Object.keys(components.hooks ?? {}) },
    { label: "MCP Servers", names: mcpServerNames },
  ].filter((group) => group.names.length > 0);
  if (componentGroups.length > 0) {
    body.push(renderTextWithStyles("Installed components:", { bold: true }));
    for (const group of componentGroups) {
      body.push(
        `${Glyph.bulletFilled} ` +
          renderTextWithStyles(`${group.label}: ${group.names.join(", ")}`, { color: Color.muted }),
      );
    }
    body.push("", "");
  }

  for (let i = 0; i < actions.length; i++) {
    const action = actions[i]!;
    const selected = i === actionIndex;
    const tone = actionTone(action.id);
    body.push(
      renderPanelRowLine(
        {
          label: action.label,
          selected,
          ...(tone === undefined
            ? {}
            : { styledLabel: renderTextWithStyles(action.label, { color: tone, bold: selected }) }),
        },
        contentWidth,
        MENU_ROW_WIDTH,
      ),
    );
  }
  if (notice) {
    body.push("");
    body.push(noticeLine(notice));
  }

  return { body, footerHints: INSTALLED_DETAILS_HINTS };
}

/**
 * The version the drill-down reports. An update installed while the session still
 * runs the previous copy names the recorded version and what activates it.
 */
function versionValue(
  plugin: LoadedPlugin,
  installation: PluginInstallation | undefined,
): string | undefined {
  const loaded = plugin.manifest.version;
  if (!installation || resolve(installation.installPath) === resolve(plugin.path)) return loaded;
  const pending = `${installation.version}${Glyph.divider}Run /reload to activate`;
  return loaded ? `${loaded} ${Glyph.arrowRight} ${pending}` : pending;
}

/** `Label: value` with the label muted, so the value is what the eye lands on. */
function factLine(label: string, value: string, color: TerminalColor = Color.text): string {
  return (
    renderTextWithStyles(`${label}: `, { color: Color.muted }) +
    renderTextWithStyles(value, { color })
  );
}

/** A failed action reads as an error; anything else is guidance under the menu. */
function noticeLine(notice: PanelNotice): string {
  if (notice.isError) {
    return renderTextWithStyles(`${Glyph.cross} ${notice.text}`, { color: Color.error });
  }
  return renderTextWithStyles(notice.text, { color: Color.muted });
}

/** A plugin that would not load, with every reason it gave and how to recover. */
export function failedPluginDetailView(detail: {
  name: string;
  marketplace: string;
  errors: readonly { message: string; recoveryHint?: string }[];
}): PanelDetailView {
  const body: string[] = [];
  body.push(renderTextWithStyles(`${detail.name} @ ${detail.marketplace}`, { bold: true }));
  body.push(
    renderTextWithStyles(
      `✘ failed to load · ${detail.errors.length} ${detail.errors.length === 1 ? "error" : "errors"}`,
      { color: Color.error },
    ),
  );
  for (const error of detail.errors) {
    body.push("");
    body.push(renderTextWithStyles(error.message, { color: Color.muted }));
    if (error.recoveryHint) {
      body.push(renderTextWithStyles(error.recoveryHint, { color: Color.muted }));
    }
  }
  return { body, footerHints: FAILED_DETAILS_HINTS };
}
