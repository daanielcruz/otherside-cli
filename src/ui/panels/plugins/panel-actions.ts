import {
  alsoEnabledText,
  changeEnabledWithDependencies,
  type EnabledChangeResult,
  registryDependencyPlugins,
  reverseDependents,
} from "@/engine/plugins/dependencies.ts";
import { removePlugin } from "@/engine/plugins/install.ts";
import { findPluginInstallation, type PluginInstallScope } from "@/engine/plugins/installations.ts";
import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import {
  installMarketplacePlugin,
  updateMarketplacePlugin,
} from "@/engine/plugins/marketplace-install.ts";
import { listAvailableMarketplaces } from "@/engine/plugins/marketplaces-store.ts";
import * as plugins from "@/engine/plugins/registry.ts";
import { cycleSkillState, setSkillState } from "@/engine/skills/overrides.ts";
import { list as listSkills } from "@/engine/skills/registry.ts";
import type { SkillState } from "@/kernel/config/config.ts";
import { openBrowser } from "@/kernel/std/browser.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { activateInstalledPlugins, activationSuffix } from "@/ui/panels/plugins/activation.ts";
import { persistFavorites } from "@/ui/panels/plugins/favorites.ts";
import { MarketplaceActions } from "@/ui/panels/plugins/marketplace-actions.ts";
import { McpActions } from "@/ui/panels/plugins/mcp-actions.ts";
import {
  completePluginAction,
  LIVE_PANEL_IO,
  operationLine,
  type PanelHost,
  type PanelIo,
  setPanelBusy,
  withReloadHint,
} from "@/ui/panels/plugins/panel-actions-support.ts";
import { favoriteIdentity } from "@/ui/panels/plugins/panel-model.ts";
import {
  type PanelEffect,
  type SkillItem,
  withData,
  withDiscover,
  withInstalled,
  withNav,
} from "@/ui/panels/plugins/panel-state.ts";
import { pluginHomepage } from "@/ui/panels/plugins/plugin-detail.ts";
import type { DiscoverItem } from "@/ui/panels/plugins/types.ts";

export type { PanelHost, PanelIo } from "@/ui/panels/plugins/panel-actions-support.ts";
export { LIVE_PANEL_IO } from "@/ui/panels/plugins/panel-actions-support.ts";

/** The async half of the panel: every effect the pure key layer can request. */
export class PanelActions {
  private catalogReloadKey = 0;
  private readonly mcp: McpActions;
  private readonly marketplaces: MarketplaceActions;

  constructor(
    private readonly host: PanelHost,
    private readonly io: PanelIo = LIVE_PANEL_IO,
  ) {
    const onDataChanged = (): void => this.bump();
    this.mcp = new McpActions(host, io, onDataChanged);
    this.marketplaces = new MarketplaceActions(host, onDataChanged);
  }

  /** Invalidate in-flight loads; the host calls this on unmount. */
  invalidate(): void {
    this.catalogReloadKey += 1;
    this.mcp.invalidate();
  }

  run(effect: PanelEffect): void {
    void this.execute(effect).catch((error: unknown) => {
      completePluginAction(this.host, { message: errorMessage(error), isError: true });
    });
  }

  private async execute(effect: PanelEffect): Promise<void> {
    switch (effect.kind) {
      case "close":
        this.host.close();
        return;
      case "install-batch":
        return this.installBatch(effect.items, effect.scope ?? "user");
      case "open-browser":
        await openBrowser(effect.url);
        return;
      case "run-detail-action":
        return this.runInstalledDetailAction(effect.plugin, effect.actionId);
      case "apply-skill-state":
        this.applySkillState(effect.item, effect.state);
        return;
      case "cycle-skill":
        this.cycleInstalledSkill(effect.item);
        return;
      case "toggle-plugin":
        await this.toggleInstalled(effect.pluginId);
        return;
      case "toggle-favorite":
        this.toggleFavorite(effect.plugin);
        return;
      case "toggle-mcp":
        return this.mcp.toggleMcpEnabled(effect.fullName, effect.currentlyEnabled);
      case "open-mcp-detail":
        return this.mcp.openMcpDetail(effect.fullName);
      case "authenticate-mcp":
        return this.mcp.authenticateMcp(effect.fullName);
      case "run-mcp-option":
        return this.mcp.runMcpDetailOption(effect.server, effect.optionId);
      case "submit-add-marketplace":
        return this.marketplaces.submitAddMarketplace();
      case "update-marketplace":
        return this.marketplaces.updateMarketplace(effect.source, effect.inDetail);
      case "remove-marketplace":
        this.marketplaces.removeMarketplace(effect.name);
        return;
      case "load-standalone-mcp":
        return this.mcp.loadStandaloneMcp();
    }
  }

  async refreshCatalog(): Promise<void> {
    const key = ++this.catalogReloadKey;
    const catalog = await this.io.refreshCatalog().catch(() => null);
    if (key !== this.catalogReloadKey || this.host.isCancelled()) return;
    this.host.setState((state) => withData(state, { catalogLoading: false }));
    if (catalog) this.bump();
    else this.host.requestRender();
  }

  async loadStandaloneMcp(): Promise<void> {
    await this.mcp.loadStandaloneMcp();
  }

  /** A data change invalidates the projected registries; installed reloads its MCP list. */
  private bump(): void {
    this.host.setState((state) => withData(state, { catalogTick: state.data.catalogTick + 1 }));
    if (this.host.getState().nav.tab === "installed") void this.mcp.loadStandaloneMcp();
    this.host.requestRender();
  }

  private async runInstalledDetailAction(plugin: LoadedPlugin, actionId: string): Promise<void> {
    const pluginId = plugins.pluginIdForPlugin(plugin);
    if (actionId === "back") {
      this.host.setState((state) =>
        withInstalled(state, { actionIndex: 0, notice: null, detail: { kind: "list" } }),
      );
      this.host.requestRender();
      return;
    }
    if (actionId === "favorite") {
      this.toggleFavorite(plugin);
      return;
    }
    const homepage = actionId === "homepage" ? pluginHomepage(plugin) : undefined;
    if (homepage) {
      void openBrowser(homepage);
      return;
    }
    if (actionId === "repository" && plugin.manifest.repository) {
      void openBrowser(plugin.manifest.repository);
      return;
    }
    if (actionId === "toggle") {
      // From a plugin's own view the change is reported above the list it returns to.
      const result = await this.toggleInstalled(pluginId);
      if (!result.success || this.host.isCancelled()) return;
      const enabled = plugins.isEnabledSetting(pluginId);
      const name = `${plugin.manifest.name}${alsoEnabledText(result.enabledDependencies ?? [])}`;
      this.finishInPanel(
        operationLine(enabled ? "Enabled" : "Disabled", name, { panelOpen: true }),
      );
      return;
    }
    if (actionId === "mark-update") {
      const installation = findPluginInstallation(pluginId);
      const marketplace = listAvailableMarketplaces().find(
        (candidate) => candidate.name === installation?.marketplace,
      );
      if (marketplace?.sourceType === "file") {
        this.host.setState((state) =>
          withInstalled(state, {
            notice: {
              text: `Local plugins cannot be updated remotely. To update, modify the source at: ./plugins/${plugin.manifest.name}`,
              isError: false,
            },
          }),
        );
        this.host.requestRender();
      }
      return;
    }
    if (actionId === "update") {
      const installation = findPluginInstallation(pluginId);
      setPanelBusy(this.host, `Updating ${pluginId}`);
      const res = await updateMarketplacePlugin(pluginId, undefined, installation?.installationId);
      const message = withReloadHint(res.message, res.success && res.changed !== false);
      completePluginAction(this.host, { message, isError: !res.success });
      if (!this.host.isCancelled()) this.bump();
      return;
    }
    if (actionId === "uninstall") {
      setPanelBusy(this.host, `Uninstalling ${pluginId}`);
      const dependents = reverseDependents(pluginId, registryDependencyPlugins());
      const res = await removePlugin(pluginId);
      if (this.host.isCancelled()) {
        completePluginAction(this.host, {
          message: res.success
            ? operationLine("Uninstalled", plugin.manifest.name, { dependents, panelOpen: false })
            : res.message,
          isError: !res.success,
        });
        return;
      }
      this.host.setState((state) => withData(state, { busy: null }));
      if (!res.success) {
        completePluginAction(this.host, { message: res.message, isError: true });
        return;
      }
      this.host.setState((state) => {
        const uninstalled = new Set(state.data.uninstalled);
        uninstalled.add(pluginId);
        return withNav(withData(state, { uninstalled }), { selected: 0 });
      });
      this.finishInPanel(
        operationLine("Uninstalled", plugin.manifest.name, { dependents, panelOpen: true }),
      );
    }
  }

  /** A detail action lands above the list, keeping the manager open for the next selection. */
  private finishInPanel(message: string): void {
    this.host.setState((state) =>
      withInstalled(withData(state, { commandResult: message }), {
        actionIndex: 0,
        notice: null,
        detail: { kind: "list" },
      }),
    );
    this.host.requestRender();
  }

  /**
   * A toggle stages in its row; a refused one keeps its reason on screen.
   *
   * @returns the engine's account of the change.
   */
  private async toggleInstalled(pluginId: string): Promise<EnabledChangeResult> {
    const next = !plugins.isEnabledSetting(pluginId);
    setPanelBusy(this.host, `${next ? "Enabling" : "Disabling"} ${pluginId}`);
    const result = await changeEnabledWithDependencies(pluginId, next);
    if (!result.success || this.host.isCancelled()) {
      completePluginAction(this.host, { message: result.message, isError: !result.success });
    } else {
      setPanelBusy(this.host, null);
    }
    if (!this.host.isCancelled()) this.bump();
    return result;
  }

  private toggleFavorite(plugin: LoadedPlugin): void {
    const identity = favoriteIdentity(plugin);
    this.host.setState((state) => {
      const favorites = new Set(state.data.favorites);
      if (favorites.has(identity)) favorites.delete(identity);
      else favorites.add(identity);
      persistFavorites(favorites);
      return withData(state, { favorites });
    });
    this.host.requestRender();
  }

  private applySkillState(item: SkillItem, next: SkillState): void {
    const skill = listSkills().find((candidate) => candidate.name === item.name);
    if (!skill) return;
    const resolved = item.authorLocked && next !== "off" ? "user-invocable-only" : next;
    setSkillState(skill, resolved);
    this.host.setState((state) => {
      const keep = new Set(state.installed.keepInPlaceIds);
      keep.add(item.id);
      return withInstalled(state, {
        keepInPlaceIds: keep,
        detail: { kind: "skill", item: { ...item, state: resolved } },
      });
    });
    this.bump();
  }

  private cycleInstalledSkill(item: SkillItem): void {
    const skill = listSkills().find((candidate) => candidate.name === item.name);
    if (!skill) return;
    cycleSkillState(skill);
    this.host.setState((state) => {
      const keep = new Set(state.installed.keepInPlaceIds);
      keep.add(item.id);
      return withInstalled(state, { keepInPlaceIds: keep });
    });
    this.bump();
  }

  private async installBatch(items: DiscoverItem[], scope: PluginInstallScope): Promise<void> {
    if (items.length === 0) return;
    this.host.setState((state) => withDiscover(state, { installError: null }));
    setPanelBusy(this.host, `Installing ${items.length} plugin${items.length === 1 ? "" : "s"}`);
    const results = [];
    for (const item of items) {
      results.push(await installMarketplacePlugin(item.marketplace, item.entry.name, scope));
    }
    const installed = results.filter((result) => result.success);
    const failures = results.filter((result) => !result.success);
    const lines = failures.map((failure) => failure.message);
    if (installed.length > 0) {
      const activation = await activateInstalledPlugins();
      lines.unshift(
        `✓ Installed ${installedSubject(items, results)}. ${activationSuffix(activation)}`,
      );
      if (!this.host.isCancelled()) {
        this.host.setState((state) => withDiscover(state, { marked: new Set(), details: null }));
      }
    }
    const failure = failures[0];
    if (failure && items.length === 1 && this.isDetailOpenFor(items[0]!)) {
      this.host.setState((state) =>
        withDiscover(withData(state, { busy: null }), {
          installError: `Failed to install: ${failure.message}`,
        }),
      );
      this.host.requestRender();
      return;
    }
    completePluginAction(this.host, {
      message: lines.join("\n") || "No plugins installed.",
      isError: failures.length > 0,
      closesPanel: failures.length === 0,
    });
  }

  /** An install refused from an entry's own detail is reported there, above its options. */
  private isDetailOpenFor(item: DiscoverItem): boolean {
    if (this.host.isCancelled()) return false;
    const open = this.host.getState().discover.details;
    return open?.marketplace === item.marketplace && open.entry.name === item.entry.name;
  }
}

/** One plugin installed reads by name; a batch reads as a count. */
function installedSubject(
  items: readonly DiscoverItem[],
  results: readonly { success: boolean }[],
): string {
  const installed = items.filter((_, index) => results[index]?.success === true);
  if (installed.length === 1) return installed[0]!.entry.name;
  return `${installed.length} plugins`;
}
