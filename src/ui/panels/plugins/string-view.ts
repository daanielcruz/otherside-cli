import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderPanelResult } from "@/ui/chrome/panel-result.ts";
import { registerFrameClient } from "@/ui/chrome/progress/frame-clients.ts";
import { FALLBACK_TERMINAL_ROWS } from "@/ui/chrome/string-view-panel.ts";
import { reloadStagedChanges } from "@/ui/panels/plugins/activation.ts";
import { consumePendingPluginCommandResult } from "@/ui/panels/plugins/command-result.ts";
import { loadFavoriteNames } from "@/ui/panels/plugins/favorites.ts";
import { LIVE_PANEL_IO, PanelActions, type PanelIo } from "@/ui/panels/plugins/panel-actions.ts";
import { panelKeyStep } from "@/ui/panels/plugins/panel-keys.ts";
import type { PanelModelReader } from "@/ui/panels/plugins/panel-keys-support.ts";
import {
  buildPanelModel,
  clampedSelection,
  type PanelViewport,
} from "@/ui/panels/plugins/panel-model.ts";
import { renderAddMarketplace, renderPanel } from "@/ui/panels/plugins/panel-render.ts";
import { initialPanelState, type PanelState, withData } from "@/ui/panels/plugins/panel-state.ts";
import type { PluginsOverlayProps } from "@/ui/panels/plugins/types.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";

/**
 * Plugins manager on the string model. Tabbed Discover / Installed / Marketplaces /
 * Errors surface with search, multi-select install, installed drill-downs (plugin /
 * MCP / skill / failed), marketplace add-update-remove, and command-result feedback.
 *
 * The class is only the host: state lives in one explicit record (`panel-state`),
 * keys resolve as pure steps returning state + effects (`panel-keys`), the model
 * is a pure projection (`panel-model`), rendering is stateless (`panel-render`),
 * and every async effect runs in `panel-actions`.
 */
class PluginsPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private cancelled = false;
  private authAbort: AbortController | null = null;
  private unregisterFrameClient: (() => void) | undefined;
  private state: PanelState;
  private viewport: PanelViewport = { width: 80, terminalRows: FALLBACK_TERMINAL_ROWS };
  private readonly actions: PanelActions;

  constructor(
    private readonly close: () => void,
    props?: unknown,
    io: PanelIo = LIVE_PANEL_IO,
  ) {
    const overlayProps = props as PluginsOverlayProps | undefined;
    const commandResult =
      overlayProps?.commandResult !== undefined
        ? (overlayProps.commandResult ?? null)
        : consumePendingPluginCommandResult();
    this.state = initialPanelState({ commandResult, favorites: loadFavoriteNames() });
    this.actions = new PanelActions(
      {
        getState: () => this.state,
        setState: (next) => {
          this.state = next(this.state);
        },
        requestRender: () => this.ctx?.requestRender(),
        isCancelled: () => this.cancelled,
        close: () => this.close(),
        setAuthAbort: (controller) => {
          this.authAbort = controller;
        },
      },
      io,
    );
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.cancelled = false;
    this.unregisterFrameClient = registerFrameClient(() => this.state.data.busy !== null);
    void this.actions.refreshCatalog();
    void this.actions.loadStandaloneMcp();
    ctx.requestRender();
  }

  unmount(): void {
    this.cancelled = true;
    reloadStagedChanges();
    this.actions.invalidate();
    this.authAbort?.abort();
    this.authAbort = null;
    this.unregisterFrameClient?.();
    this.unregisterFrameClient = undefined;
    this.ctx = undefined;
  }

  /** Builds the model for a state and keeps what the read settled (clamp, windows). */
  private readonly readModel: PanelModelReader = (state) => {
    const viewport = {
      ...this.viewport,
      terminalRows: this.ctx?.terminalRows?.() ?? this.viewport.terminalRows,
    };
    const built = buildPanelModel(state, viewport);
    const settled = clampedSelection(built.next, built.model);
    this.state = settled;
    return { state: settled, model: built.model };
  };

  render(width: number): string[] {
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    this.viewport = { width, terminalRows };
    if (this.state.data.result) {
      return renderPanelResult(
        {
          command: "/plugins",
          title: "Plugins",
          result: this.state.data.result,
          maxRows: terminalRows,
        },
        width,
      );
    }
    if (this.state.marketplaces.addInput !== null) {
      return renderAddMarketplace(this.state, width);
    }
    const io = { maxRows: () => terminalRows };
    const { state, model } = this.readModel(this.state);
    return renderPanel(state, model, width, io);
  }

  handleKey(key: KeyEventData): void {
    if (this.state.data.result) {
      if (key.name !== "return" && key.name !== "escape" && key.name !== "left") return;
      this.state = withData(this.state, { result: null });
      this.ctx?.requestRender();
      return;
    }
    // Browser authorization owns Escape until its cancellation has settled.
    if (this.state.data.busy && this.authAbort) {
      // Stops an authorization in flight, which is not a panel leaving.
      if (key.name === "escape") this.authAbort.abort();
      return;
    }
    if (this.state.data.busy) {
      if (key.name === "escape") this.close();
      return;
    }

    const outcome = panelKeyStep(this.state, key, this.readModel);
    if (outcome === undefined) return;
    this.state = outcome.state;
    for (const effect of outcome.effects ?? []) this.actions.run(effect);
    this.ctx?.requestRender();
  }
}

export function createPluginsPanel(
  close: () => void,
  props?: unknown,
  io?: PanelIo,
): StringViewPanel {
  return new PluginsPanel(close, props, io);
}
