import { addMarketplace, refreshMarketplace } from "@/engine/plugins/marketplace.ts";
import {
  listAvailableMarketplaces,
  removeKnownMarketplace,
} from "@/engine/plugins/marketplaces-store.ts";
import { UPDATING_MARKETPLACE } from "@/ui/panels/plugins/marketplace-detail.ts";
import {
  completePluginAction,
  type PanelHost,
  setPanelBusy,
} from "@/ui/panels/plugins/panel-actions-support.ts";
import {
  resetForTab,
  withData,
  withDiscover,
  withMarketplaces,
  withNav,
} from "@/ui/panels/plugins/panel-state.ts";

/** What a finished detail-screen refresh says, counting the plugin versions it moved. */
function updatedMarketplaceLine(bumped: number): string {
  const bump = bumped > 0 ? ` (${bumped} plugin${bumped === 1 ? "" : "s"} bumped)` : "";
  return `Updated 1 marketplace${bump}`;
}

/**
 * The marketplace half of the panel's async side: adds, refreshes, and removals,
 * with the busy line gating a second submission until the first settles.
 */
export class MarketplaceActions {
  constructor(
    private readonly host: PanelHost,
    private readonly onDataChanged: () => void,
  ) {}

  // A pending add/update owns the panel: the busy state both paints the spinner
  // line and refuses a second submission until the first settles.
  async submitAddMarketplace(): Promise<void> {
    if (this.host.getState().data.busy) return;
    const source = (this.host.getState().marketplaces.addInput ?? "").trim();
    if (source.length === 0) return;
    setPanelBusy(this.host, "Adding marketplace to configuration…");
    try {
      const res = await addMarketplace(source, (message) => {
        if (!this.host.isCancelled()) setPanelBusy(this.host, message);
      });
      if (!this.host.isCancelled()) {
        this.host.setState((state) =>
          withMarketplaces(withData(state, { busy: null }), { addInput: null }),
        );
        this.onDataChanged();
      }
      if (res.ok && res.name && !this.host.isCancelled()) {
        this.browseAddedMarketplace(res.name);
        return;
      }
      completePluginAction(this.host, {
        message: res.ok
          ? `Added marketplace ${res.name} (${res.count} plugins)`
          : (res.error ?? "Failed to add marketplace"),
        isError: !res.ok,
      });
    } finally {
      if (!this.host.isCancelled() && this.host.getState().data.busy) {
        setPanelBusy(this.host, null);
      }
    }
  }

  /** A marketplace just added opens on its own plugins, ready to install from. */
  private browseAddedMarketplace(name: string): void {
    this.host.setState((state) =>
      resetForTab(withNav(withDiscover(state, { marketplaceFilter: name }), { tab: "discover" })),
    );
    this.host.requestRender();
  }

  /**
   * A refresh started from the detail screen stays there: the busy line feeds the
   * screen's own progress block and the outcome lands above its action menu. One
   * started from the roster uses the shared acknowledgement screen.
   */
  async updateMarketplace(source: string, inDetail: boolean): Promise<void> {
    if (this.host.getState().data.busy) return;
    setPanelBusy(this.host, UPDATING_MARKETPLACE);
    try {
      const known = listAvailableMarketplaces().find((entry) => entry.source === source);
      const res = known
        ? await refreshMarketplace(known, (message) => {
            if (!this.host.isCancelled()) setPanelBusy(this.host, message);
          })
        : { ok: false, error: `Marketplace not found: ${source}` };
      if (this.host.isCancelled()) {
        completePluginAction(this.host, {
          message: res.ok
            ? updatedMarketplaceLine(res.bumped ?? 0)
            : (res.error ?? "Failed to update marketplace"),
          isError: !res.ok,
        });
        return;
      }
      this.host.setState((state) => withData(state, { busy: null }));
      if (!inDetail) {
        completePluginAction(this.host, {
          message: res.ok
            ? `Updated marketplace ${res.name} (${res.count} plugins)`
            : (res.error ?? "Failed to update marketplace"),
          isError: !res.ok,
        });
      } else {
        const notice = res.ok
          ? { text: updatedMarketplaceLine(res.bumped ?? 0), isError: false }
          : { text: res.error ?? "failed to update marketplace", isError: true };
        this.host.setState((state) => withMarketplaces(state, { detailNotice: notice }));
      }
      this.onDataChanged();
    } finally {
      if (!this.host.isCancelled() && this.host.getState().data.busy) {
        setPanelBusy(this.host, null);
      }
    }
  }

  removeMarketplace(name: string): void {
    const removed = removeKnownMarketplace(name);
    if (removed) {
      completePluginAction(this.host, {
        message: "✔ Removed 1 marketplace",
        isError: false,
        closesPanel: true,
      });
      this.host.setState((state) =>
        withNav(withMarketplaces(state, { view: "list" }), {
          selected: Math.max(0, state.nav.selected - 1),
        }),
      );
    } else {
      completePluginAction(this.host, { message: `Marketplace not found: ${name}`, isError: true });
    }
    this.onDataChanged();
  }
}
