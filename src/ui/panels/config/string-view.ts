import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { listOutputStyles, type OutputStyleOption } from "@/engine/output-styles/loader.ts";
import {
  applySettingPatch,
  SETTING_GROUP_PAGES,
  type SettingChange,
  SettingRefusal,
  saveSettingChange,
  settingChange,
} from "@/engine/settings/index.ts";
import {
  listConversationDevices,
  recentConversationDevices,
} from "@/engine/voice/conversation/device-listing.ts";
import { loadConfigSync, type UserConfig, updateConfig } from "@/kernel/config/config.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import {
  type CredentialsBundle,
  loadAll as loadCredentials,
} from "@/kernel/storage/credentials.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { applyBrokerEvent } from "@/store/subscribers/broker.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { isCtrlC, panelKey } from "@/ui/chrome/panel-keys.ts";
import { cycleTabForKey } from "@/ui/chrome/panel-tabs.ts";
import {
  readStringViewBrokerState,
  saveDefaultPermissionMode,
} from "@/ui/chrome/status/string-view-state.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  panelContentWidth,
  renderFooterPanel,
  windowedListBody,
} from "@/ui/chrome/string-view-panel.ts";
import { pickerStepDirection } from "@/ui/chrome/value-picker.ts";
import {
  CONFIG_TABS,
  configDownKey,
  configSearchKey,
  configTabId,
  configTabJump,
  configUpKey,
  halfPageRowCursor,
  languageDraftAfterKey,
  outputStyleCursorAfterKey,
  tabHasSearch,
} from "@/ui/panels/config/panel-keys.ts";
import {
  cycledPermissionMode,
  steppedSettingChange,
  steppedTerminalConfig,
} from "@/ui/panels/config/row-actions.ts";
import {
  configPatch,
  configSettingsContext,
  filterRows,
  type PanelDevices,
  rowOpensPanel,
  rowsFor,
  type SettingsRow,
  settingsPageOf,
} from "@/ui/panels/config/rows.ts";
import {
  type Focus,
  footerHints,
  isCursorRow,
  languageEditorLines,
  languageFooterHints,
  outputStyleFooterHints,
  outputStylePickerLines,
  renderSettingsRows,
} from "@/ui/panels/config/view-rows.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color } from "@/ui/theme/theme.ts";
import { stepWindowRole } from "./window-roles.ts";

const CONTENT_PAD = 2;

/**
 * Settings overlay on the string model. Tabbed footer panel: Details, then the
 * Models, Behaviour and Voice settings pages and the terminal's own rows; rows
 * cycle/toggle via Enter/←/→ (and Space), persist through `updateConfig`, and
 * session-scoped broker fields patch via `dispatch`. The panel opens with search
 * focused; `up` hands focus to the tab header (shared chrome focus model: chips,
 * `cycleTabForKey`, `searchKeyTransition`) and `down` returns it. The language row
 * opens a free-text editor. Escape cancels the editor or clears/exits search first,
 * and closes only from the root view.
 */
class ConfigPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private cfg: UserConfig;
  private tabIdx: number;
  private focus: Focus;
  private query = "";
  private searchCursor: number | undefined;
  private rowIdx = 0;
  private listOffset = 0;
  /** Setting rows the last frame showed at once; the half-page keys step by half. */
  private listRows = 1;
  private credentials: CredentialsBundle | null = null;
  /** What every redraw reads: a recent list or "listing" until the page's own listing returns. */
  private audioDevices: PanelDevices = recentConversationDevices() ?? "listing";
  /** Stamps a listing so one started for an earlier page opening is not kept. */
  private deviceListing = 0;
  /** Set when the page holding the device rows opens; the next redraw starts its listing. */
  private deviceRefreshDue = true;
  private languageDraft = "";
  private stylePicker: { options: OutputStyleOption[]; cursor: number } | null = null;
  /** Merged view of the style (a project-local value shadows the user one). */
  private outputStyleValue: string;

  constructor(
    private readonly close: () => void,
    props?: unknown,
  ) {
    this.cfg = loadConfigSync();
    this.outputStyleValue = resolveConfig(process.cwd()).outputStyle ?? "default";
    this.languageDraft = this.cfg.language ?? "";
    this.tabIdx = resolveInitialTab(props);
    // The panel opens ready to filter: search holds focus on the config tab and
    // the header only takes it via `up`. A tab without search keeps the header.
    this.focus = tabHasSearch(configTabId(this.tabIdx)) ? "search" : "tabs";
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    void loadCredentials()
      .then((loaded) => {
        this.credentials = loaded;
        this.ctx?.requestRender();
      })
      .catch(() => {
        this.credentials = {};
        this.ctx?.requestRender();
      });
    ctx.requestRender();
  }

  unmount(): void {
    this.deviceListing++;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const activeTab = configTabId(this.tabIdx);
    const filtered = this.filteredRows();
    const options = this.cursorRows(filtered);
    if (this.rowIdx >= options.length) this.rowIdx = Math.max(0, options.length - 1);
    const selectedRow = options[this.rowIdx];
    const editingLanguage = this.focus === "language";

    const spec: FooterPanelSpec = {
      command: "/config",
      tabs: CONFIG_TABS.map(({ label }) => ({ label })),
      activeTab: this.tabIdx,
      headerFocused: this.focus === "tabs",
      maxRows: this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS,
      footerHints: editingLanguage
        ? languageFooterHints()
        : footerHints(activeTab, this.focus, selectedRow),
      body: [],
    };
    if (tabHasSearch(activeTab) && !editingLanguage && this.focus !== "outputStyle") {
      spec.search = {
        query: this.query,
        placeholder: "Search settings…",
        focused: this.focus === "search",
        ...(this.searchCursor !== undefined ? { cursorOffset: this.searchCursor } : {}),
      };
      spec.searchMarginTop = 2;
    }

    if (this.focus === "outputStyle" && this.stylePicker !== null) {
      spec.body = outputStylePickerLines(
        this.stylePicker.options,
        this.stylePicker.cursor,
        this.outputStyleValue,
      );
      spec.footerHints = outputStyleFooterHints();
    } else if (editingLanguage) {
      spec.body = languageEditorLines(this.languageDraft);
    } else if (filtered.length === 0) {
      spec.body = [
        renderTextWithStyles(`No settings match "${this.query}"`, { color: Color.muted }),
      ];
    } else {
      spec.body = this.settingsListBody(filtered, selectedRow, spec, width);
    }

    this.scheduleDeviceListing();
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): boolean | void {
    if (isCtrlC(key)) {
      if (this.focus === "outputStyle") {
        this.stylePicker = null;
        this.focus = "body";
        this.ctx?.requestRender();
        return true;
      }
      if (this.focus === "language") {
        this.focus = "body";
        this.ctx?.requestRender();
        return true;
      }
      if (this.query.length > 0) {
        this.query = "";
        this.searchCursor = 0;
        this.rowIdx = 0;
        this.ctx?.requestRender();
        return true;
      }
      this.close();
      return true;
    }
    if (this.focus === "outputStyle") {
      this.handleStylePickerKey(key);
      return;
    }
    if (this.focus === "language") {
      this.handleLanguageKey(key);
      return;
    }

    const cycledTab = cycleTabForKey({
      key,
      activeTab: this.tabIdx,
      tabCount: CONFIG_TABS.length,
      headerFocused: this.focus === "tabs",
    });
    if (cycledTab !== undefined) {
      this.showTab(cycledTab);
      return;
    }

    if (this.applySearchTransition(key)) return;

    const jump = configTabJump(key, this.tabIdx, this.focus);
    if (jump !== undefined) {
      this.focus = jump.focus;
      this.showTab(jump.tabIdx);
      return;
    }

    if (key.ctrl && (key.name === "u" || key.name === "d")) {
      if (this.focus === "body") {
        const rows = this.cursorRows();
        if (rows.length > 0) {
          this.rowIdx = halfPageRowCursor(
            this.rowIdx,
            this.listRows,
            rows.length,
            key.name === "d" ? 1 : -1,
          );
          this.ctx?.requestRender();
        }
      }
      return;
    }
    if (key.name === "up") {
      const move = configUpKey({
        focus: this.focus,
        activeTab: configTabId(this.tabIdx),
        rowIdx: this.rowIdx,
      });
      if (move !== undefined) {
        if (move.focus !== undefined) this.focus = move.focus;
        if (move.rowIdx !== undefined) this.rowIdx = move.rowIdx;
        this.ctx?.requestRender();
      }
      return;
    }
    if (key.name === "down") {
      const move = configDownKey({
        focus: this.focus,
        activeTab: configTabId(this.tabIdx),
        rowIdx: this.rowIdx,
        rowCount: this.cursorRows().length,
      });
      if (move !== undefined) {
        if (move.focus !== undefined) this.focus = move.focus;
        if (move.rowIdx !== undefined) this.rowIdx = move.rowIdx;
        this.ctx?.requestRender();
      }
      return;
    }
    if (panelKey(key) === "close") {
      // Root-view leave: search and language consume theirs above, so the panel
      // only closes from the header or the list.
      this.close();
      return;
    }

    if (this.focus !== "body") return;

    const step = pickerStepDirection(key);
    if (step !== null) {
      const selected = this.cursorRows()[this.rowIdx];
      if (selected && selected.kind !== "readonly" && !rowOpensPanel(selected)) {
        this.applyRow(selected, step);
      }
      return;
    }
    const rowAction = panelKey(key);
    if (rowAction === "confirm") {
      const selected = this.cursorRows()[this.rowIdx];
      // A picker takes the next choice, the same step the right arrow makes.
      if (selected) this.applyRow(selected, selected.choices === undefined ? 0 : 1);
      return;
    }
    if (rowAction === "toggle") {
      const selected = this.cursorRows()[this.rowIdx];
      if (selected) {
        this.applyRow(selected, rowOpensPanel(selected) ? 0 : 1);
      }
    }
  }

  /**
   * Route the key through the shared search machine. Only the config tab has a
   * search box; the tab row above it makes `up` an exit to the header.
   */
  private applySearchTransition(key: KeyEventData): boolean {
    if (!tabHasSearch(configTabId(this.tabIdx))) return false;
    const update = configSearchKey(key, {
      focused: this.focus === "search",
      query: this.query,
      cursorOffset: this.searchCursor,
    });
    if (update === undefined) return false;
    if (update.resetRows) this.rowIdx = 0;
    this.query = update.query;
    this.searchCursor = update.cursorOffset;
    if (update.focus !== undefined) this.focus = update.focus;
    this.ctx?.requestRender();
    return true;
  }

  private handleStylePickerKey(key: KeyEventData): void {
    const picker = this.stylePicker;
    if (picker === null) return;
    const outcome = outputStyleCursorAfterKey(picker.cursor, picker.options.length, key);
    if (outcome === undefined) return;
    if (outcome.kind === "move") {
      picker.cursor = outcome.cursor;
    } else {
      if (outcome.kind === "commit") {
        const chosen = picker.options[picker.cursor];
        if (chosen !== undefined)
          this.applySettingChange(
            settingChange(this.settingsContext(picker.options), "outputStyle", chosen.value),
          );
      }
      this.stylePicker = null;
      this.focus = "body";
    }
    this.ctx?.requestRender();
  }

  private handleLanguageKey(key: KeyEventData): void {
    const outcome = languageDraftAfterKey(this.languageDraft, key);
    if (outcome === undefined) return;
    if (outcome.kind === "commit") {
      this.applySettingChange(settingChange(this.settingsContext(), "language", outcome.draft));
      this.languageDraft = outcome.draft;
      this.focus = "body";
      this.ctx?.requestRender();
      return;
    }
    if (outcome.kind === "cancel") {
      this.languageDraft = this.cfg.language ?? "";
      this.focus = "body";
      this.ctx?.requestRender();
      return;
    }
    this.languageDraft = outcome.draft;
    this.ctx?.requestRender();
  }

  private filteredRows(): SettingsRow[] {
    return filterRows(this.currentRows(), this.query);
  }

  private cursorRows(rows = this.filteredRows()): SettingsRow[] {
    return rows.filter(isCursorRow);
  }

  private settingsListBody(
    rows: SettingsRow[],
    selectedRow: SettingsRow | undefined,
    spec: FooterPanelSpec,
    width: number,
  ): string[] {
    const terminalRows = this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
    const bodyRows = footerPanelBodyBudget(spec, terminalRows, width);
    const rendered = renderSettingsRows(
      rows,
      this.focus === "body" ? selectedRow : undefined,
      panelContentWidth(width),
    );
    const windowed = windowedListBody({
      items: rendered,
      cursor: selectedRow ? rows.indexOf(selectedRow) : 0,
      budgetRows: bodyRows,
      previousStart: this.rowIdx === 0 ? 0 : this.listOffset,
      renderItem: (lines) => lines,
      markerIndent: CONTENT_PAD,
    });
    this.listRows = this.cursorRows(rows.slice(windowed.from, windowed.to)).length;
    this.listOffset = windowed.from;
    return windowed.lines;
  }

  private currentRows(): SettingsRow[] {
    const tab = configTabId(this.tabIdx);
    return rowsFor({
      tab,
      state: readStringViewBrokerState(),
      // The row shows the resolved style, which a project-local write can own.
      cfg: { ...this.cfg, outputStyle: this.outputStyleValue },
      version: OTHERSIDE_VERSION,
      credentials: this.credentials,
      audioDevices: this.showsDevices() ? this.audioDevices : null,
    });
  }

  private showsDevices(): boolean {
    return settingsPageOf(configTabId(this.tabIdx)) === SETTING_GROUP_PAGES.Voice;
  }

  /** A tab opened: its rows start at the top, and the device page lists the devices again. */
  private showTab(tabIdx: number): void {
    this.tabIdx = tabIdx;
    this.rowIdx = 0;
    this.listOffset = 0;
    if (this.showsDevices()) {
      this.audioDevices = recentConversationDevices() ?? "listing";
      this.deviceRefreshDue = true;
    }
    this.ctx?.requestRender();
  }

  /**
   * Listing takes the audio system seconds, so it runs off the event loop, once
   * per page opening, and the frames meanwhile show the devices as listing. Its
   * result is kept only while the opening that asked for it is still showing.
   */
  private scheduleDeviceListing(): void {
    if (!this.deviceRefreshDue || !this.showsDevices()) return;
    this.deviceRefreshDue = false;
    const ticket = ++this.deviceListing;
    void listConversationDevices().then((devices) => {
      if (ticket !== this.deviceListing || this.ctx === undefined || !this.showsDevices()) return;
      this.audioDevices = devices;
      this.ctx.requestRender();
    });
  }

  private persist(next: UserConfig): void {
    const patch = configPatch(this.cfg, next);
    this.cfg = next;
    void updateConfig((current) => {
      applySettingPatch(current, patch);
    });
    this.ctx?.requestRender();
  }

  private applyRow(row: SettingsRow, direction: number): void {
    switch (row.kind) {
      case "windowRole":
        this.persist(stepWindowRole(this.cfg, row, direction, this.credentials));
        break;
      case "outputStyle": {
        const options = listOutputStyles(process.cwd());
        const active = options.findIndex((option) => option.value === this.outputStyleValue);
        this.stylePicker = { options, cursor: Math.max(0, active) };
        this.focus = "outputStyle";
        this.ctx?.requestRender();
        break;
      }
      case "permission": {
        const state = readStringViewBrokerState();
        const mode = cycledPermissionMode(state.permissionMode, direction);
        applyBrokerEvent({ kind: "set_permission_mode", mode }, { permissionMode: mode });
        saveDefaultPermissionMode(mode);
        this.ctx?.requestRender();
        break;
      }
      case "language":
        if (direction === 0) {
          this.languageDraft = this.cfg.language ?? "";
          this.focus = "language";
          this.ctx?.requestRender();
        }
        break;
      case "readonly":
        break;
      default:
        if (row.settingId === undefined) this.stepTerminalRow(row.id, direction < 0 ? -1 : 1);
        else
          this.applySettingChange(
            steppedSettingChange(this.settingsContext(), row.settingId, direction),
          );
    }
  }

  private settingsContext(outputStyles: readonly OutputStyleOption[] = []) {
    return configSettingsContext(
      {
        state: readStringViewBrokerState(),
        cfg: { ...this.cfg, outputStyle: this.outputStyleValue },
        credentials: this.credentials,
        audioDevices: this.audioDevices,
      },
      outputStyles,
    );
  }

  /** An agent setting written by the code every client shares, then applied to this session. */
  private applySettingChange(change: SettingChange | SettingRefusal | null): void {
    if (change === null || change instanceof SettingRefusal) return;
    const { effect } = change;
    if (effect?.kind === "multiProvider")
      applyBrokerEvent(
        { kind: "set_multi_provider", enabled: effect.enabled },
        { multiProvider: effect.enabled },
      );
    if (change.scope.kind === "user") {
      this.cfg = { ...this.cfg };
      applySettingPatch(this.cfg, change.patch);
    } else this.outputStyleValue = change.patch.outputStyle ?? this.outputStyleValue;
    void saveSettingChange(change);
    this.ctx?.requestRender();
  }

  private stepTerminalRow(id: string | undefined, direction: 1 | -1): void {
    const step = steppedTerminalConfig(this.cfg, id, direction);
    if (step === null) return;
    this.persist(step.cfg);
    if (step.verbose !== undefined) {
      dispatch({ type: "view/setVerboseTranscript", verbose: step.verbose });
    }
  }
}

function resolveInitialTab(props: unknown): number {
  const value =
    typeof props === "object" && props !== null && "initialTab" in props
      ? (props as { initialTab?: unknown }).initialTab
      : undefined;
  const idx = CONFIG_TABS.findIndex((tab) => tab.id === value);
  return idx >= 0 ? idx : 1;
}

export function createConfigPanel(close: () => void, props?: unknown): StringViewPanel {
  return new ConfigPanel(close, props);
}
