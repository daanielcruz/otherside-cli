import type { SessionSignInRef } from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import { getProviderConfig } from "@/engine/contract/registry.ts";
import { type UsageHistory, usageHistory } from "@/engine/session/usage/history.ts";
import { getUsageLimitSnapshot, type UsageLimitSnapshot } from "@/engine/session/usage/limits.ts";
import { emptyProviderUsage, type UsageByProvider } from "@/engine/session/usage/provider.ts";
import { listProviderCooldowns } from "@/engine/session/usage/provider-health.ts";
import { subscribeUsageResets } from "@/engine/session/usage/resets.ts";
import { allTimeUsageByProviderAsync } from "@/engine/session/usage/store.ts";
import { isProviderId, type ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { appStore, dispatch } from "@/store/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { wrapProse } from "@/terminal-runtime/text/ansi-wrap.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { cycleTabForKey } from "@/ui/chrome/panel-tabs.ts";
import { registerFrameClient } from "@/ui/chrome/progress/frame-clients.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type FooterPanelSpec,
  footerPanelBodyBudget,
  footerPanelScrollState,
  panelContentWidth,
  renderFooterPanel,
  renderPanelRowLine,
  scrollBodyLines,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import { pickerStepDirection } from "@/ui/chrome/value-picker.ts";
import { ResetConfirmation, usableResetOffer } from "@/ui/panels/quota/reset-confirm.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { type AccountView, createAccountView } from "@/ui/panels/usage/account-view.ts";
import {
  activityRows,
  blockedRoutingRows,
  cooldownRows,
  historyFooterHints,
  providerRows,
  totalUsage,
  type UsageInitialTab,
  type UsageRow,
  type UsageTab,
  usageFooterHints,
  usageTabIndex,
} from "@/ui/panels/usage/data.ts";
import {
  historyDayLines,
  historyModelLines,
  historyTotalRows,
  PRICE_SOURCE_NOTE,
  periodDaysText,
  stepUsagePeriod,
  summarizeUsageHistory,
  USAGE_PERIOD_LABELS,
  type UsagePeriodId,
  usageHistoryRange,
  usagePeriod,
} from "@/ui/panels/usage/history.ts";
import { type ProviderActivity, readingLines } from "@/ui/panels/usage/plan-lines.ts";
import { USE_RESET_KEY, withResetHint } from "@/ui/panels/usage/reset-lines.ts";
import { initialAccountTab, usageHeader, usageTabs } from "@/ui/panels/usage/tabs.ts";
import { Color } from "@/ui/theme/theme.ts";

const CONTENT_PAD = 2;
const ROW_LABEL_WIDTH = 22;
/** How soon the history tab reads again while older session files are still being folded. */
const HISTORY_FILL_MS = 1_000;

interface HistoryRead {
  period: UsagePeriodId;
  /** The clock the read was asked at; its local days are the ones it shows. */
  atMs: number;
  history: UsageHistory;
}

interface UsagePanelProps {
  initialTab?: UsageInitialTab;
  command?: string;
}

class UsagePanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private unsub: (() => void) | undefined;
  private unregisterFrameClient: (() => void) | undefined;
  private alive = false;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private scrollPageSize = 1;

  private tabs = usageTabs();
  private selectedTab: UsageTab;
  private readonly accounts = new Map<UsageTab, AccountView>();
  private readonly command: string;
  private offlineFallback: UsageByProvider | undefined;

  private historyPeriod: UsagePeriodId = "today";
  private historyPeriodFocused = false;
  private historyRead: HistoryRead | null = null;
  private historyReading = false;
  private historyGen = 0;
  private historyFillTimer: ReturnType<typeof setTimeout> | undefined;
  /** First body row shown when the history is taller than the frame. */
  private historyScroll = 0;
  /** Rows one page of the history moves; zero while it fits. */
  private historyPageRows = 0;

  private confirmation: ResetConfirmation | undefined;
  private unsubscribeResets: (() => void) | undefined;

  constructor(
    private readonly close: () => void,
    props?: unknown,
  ) {
    const p = narrowProps(props);
    this.selectedTab = initialAccountTab(this.tabs, p.initialTab);
    this.command = p.command ?? "/usage";
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.alive = true;
    this.unregisterFrameClient = registerFrameClient(
      () => this.accounts.get(this.selectedTab)?.loading || this.historyLoading(),
    );
    this.unsub = appStore.subscribe(() => {
      this.ctx?.requestRender();
    });
    this.unsubscribeResets = subscribeUsageResets(() => {
      if (this.confirmation && !this.confirmation.isWorking() && !this.confirmation.liveOffer())
        this.confirmation = undefined;
      this.ctx?.requestRender();
    });
    this.selectTab(this.selectedTab);
  }

  unmount(): void {
    this.alive = false;
    for (const account of this.accounts.values()) account.dispose();
    this.accounts.clear();
    clearTimeout(this.historyFillTimer);
    this.unregisterFrameClient?.();
    this.unregisterFrameClient = undefined;
    this.unsub?.();
    this.unsub = undefined;
    this.unsubscribeResets?.();
    this.unsubscribeResets = undefined;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    if (this.confirmation) return this.confirmation.render(width);
    const tabIdx = usageTabIndex(this.tabs, this.selectedTab);
    const contentWidth = panelContentWidth(width);
    const header = usageHeader(this.tabs, tabIdx, contentWidth);
    if (this.selectedTab === "history") {
      const spec = this.historySpec(header, this.historyBody(contentWidth), width);
      return renderFooterPanel(spec, width);
    }
    const account = this.accounts.get(this.selectedTab);
    const resetProvider = account?.resetProvider;
    const spec: FooterPanelSpec = {
      command: this.command,
      ...header,
      headerFocused: true,
      footerHints: withResetHint(
        usageFooterHints({ canRefresh: account?.canRefresh ?? false }),
        !!resetProvider && usableResetOffer(resetProvider) !== undefined,
      ),
      maxRows: this.terminalRows(),
      scrollOffset: this.scrollOffset,
      body:
        this.selectedTab === "general"
          ? this.generalBody(contentWidth)
          : (account?.lines(contentWidth, this.providerActivity()) ?? []),
    };
    const scroll = footerPanelScrollState(spec, width);
    this.scrollOffset = scroll.offset;
    this.maxScrollOffset = scroll.maxOffset;
    this.scrollPageSize = scroll.pageSize;
    spec.scrollOffset = this.scrollOffset;
    return renderFooterPanel(spec, width);
  }

  handleKey(key: KeyEventData): void {
    if (this.confirmation) {
      this.confirmation.handleKey(key);
      return;
    }
    if (panelKey(key) === "close") {
      this.close();
      return;
    }
    if (this.selectedTab === "history" && this.handleHistoryKey(key)) return;
    if (this.selectedTab !== "history") {
      const nextScroll = scrollKeyAction(key, {
        offset: this.scrollOffset,
        maxOffset: this.maxScrollOffset,
        pageSize: this.scrollPageSize,
      });
      if (nextScroll !== undefined && nextScroll !== this.scrollOffset) {
        this.scrollOffset = nextScroll;
        this.ctx?.requestRender();
        return;
      }
    }
    if (!key.ctrl && !key.meta && !key.isPasted) {
      if (key.sequence?.toLowerCase() === "r") {
        this.refreshActiveUsage();
        return;
      }
      if (key.sequence === USE_RESET_KEY) {
        const provider = this.accounts.get(this.selectedTab)?.resetProvider;
        if (provider) this.confirmReset(provider);
        return;
      }
    }

    const cycledTab = cycleTabForKey({
      key,
      activeTab: usageTabIndex(this.tabs, this.selectedTab),
      tabCount: this.tabs.length,
      headerFocused: !(this.selectedTab === "history" && this.historyPeriodFocused),
    });
    if (cycledTab !== undefined) this.selectTab(this.tabs[cycledTab]!.id);
  }

  private selectTab(id: UsageTab): void {
    clearTimeout(this.historyFillTimer);
    const tab = this.tabs[usageTabIndex(this.tabs, id)]!;
    this.selectedTab = tab.id;
    this.scrollOffset = 0;
    if (tab.account && !this.accounts.has(tab.id)) {
      const account = createAccountView(tab.account, () => this.ctx?.requestRender());
      this.accounts.set(tab.id, account);
    }
    if (!this.alive) return;
    if (tab.id === "history") {
      if (!this.historyRead?.history.complete && !this.historyReading) this.readHistory();
    } else {
      if (!tab.account?.extraSignInId && !this.offlineFallback) void this.hydrateOffline();
      this.accounts.get(tab.id)?.load();
    }
    this.ctx?.requestRender();
  }

  private refreshActiveUsage(): void {
    if (!this.alive || this.selectedTab === "general") return;
    if (this.selectedTab === "history") {
      if (!this.historyReading) this.readHistory();
      return;
    }
    this.tabs = usageTabs();
    const ids = new Set(this.tabs.map((tab) => tab.id));
    for (const [id, account] of this.accounts) {
      if (ids.has(id)) continue;
      account.dispose();
      this.accounts.delete(id);
    }
    if (!ids.has(this.selectedTab)) {
      this.selectTab("general");
      return;
    }
    this.accounts.get(this.selectedTab)?.refresh();
    this.ctx?.requestRender();
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }

  /** Opens the same confirmation the quota stop uses, for the tab's usable reset. */
  private confirmReset(provider: ProviderId): void {
    const offer = usableResetOffer(provider);
    if (!offer) return;
    this.confirmation = new ResetConfirmation({
      provider,
      offer,
      keep: () => {
        this.confirmation = undefined;
        this.ctx?.requestRender();
      },
      close: () => {
        if (this.alive) this.close();
      },
      requestRender: () => this.ctx?.requestRender(),
      terminalRows: () => this.terminalRows(),
    });
    this.ctx?.requestRender();
  }

  private offlineUsageByProvider(): UsageByProvider {
    const store = appStore.getState().usage.offlineByProvider;
    return Object.keys(store).length > 0 ? store : (this.offlineFallback ?? {});
  }

  /** Session and all-time counters have no sign-in dimension. */
  private providerActivity(): ProviderActivity | undefined {
    if (!isProviderId(this.selectedTab)) return undefined;
    const provider = this.selectedTab;
    const state = readStringViewBrokerState();
    const { view, usage: sessionUsage } = appStore.getState();
    const usage = sessionUsage.byProvider[provider] ?? emptyProviderUsage();
    const active = provider === state.provider;
    return {
      provider,
      model: active ? state.model : (usage.lastModel ?? providerDefaultModel(provider)),
      usage,
      offlineUsage: this.offlineUsageByProvider()[provider] ?? emptyProviderUsage(),
      context: active && !view.contextWarningSuppressed ? sessionUsage.mainLastContext : undefined,
    };
  }

  private activeSession(): SessionSignInRef | undefined {
    const sessionId = getActiveSessionId();
    return sessionId ? { sessionId } : undefined;
  }

  private limitSnapshot(session: SessionSignInRef | undefined): UsageLimitSnapshot {
    return (
      (appStore.getState().engine.usageLimitSnapshot as UsageLimitSnapshot | undefined) ??
      getUsageLimitSnapshot(session)
    );
  }

  private generalBody(contentWidth: number): string[] {
    const usageByProvider = appStore.getState().usage.byProvider;
    const offlineUsageByProvider = this.offlineUsageByProvider();
    const total = totalUsage(usageByProvider);
    const offlineTotal = totalUsage(offlineUsageByProvider);
    const session = this.activeSession();
    const routingRows = [
      ...cooldownRows(listProviderCooldowns(session)),
      ...blockedRoutingRows(this.limitSnapshot(session).routing, session),
    ];

    const body: string[] = [];
    pushSection(body, "Current session (all providers)", activityRows(total), contentWidth);
    body.push("");
    pushSection(body, "All time (all providers)", activityRows(offlineTotal), contentWidth);
    if (routingRows.length > 0) {
      body.push("");
      pushRoutingSection(body, routingRows, contentWidth);
    }
    body.push("");
    pushSection(
      body,
      "Providers",
      providerRows(usageByProvider, offlineUsageByProvider),
      contentWidth,
    );
    return body;
  }

  /**
   * The history tab's frame. A body taller than the frame shows one page with
   * markers for the rows above and below, and PgUp/PgDn move it a page.
   */
  private historySpec(
    header: ReturnType<typeof usageHeader>,
    body: string[],
    width: number,
  ): FooterPanelSpec {
    const spec: FooterPanelSpec = {
      command: this.command,
      ...header,
      headerFocused: !this.historyPeriodFocused,
      footerHints: historyFooterHints({ periodFocused: this.historyPeriodFocused, paged: true }),
      maxRows: this.terminalRows(),
      body,
    };
    const budget = footerPanelBodyBudget({ ...spec, body: [] }, this.terminalRows(), width);
    if (body.length <= budget) {
      this.historyScroll = 0;
      this.historyPageRows = 0;
      return {
        ...spec,
        footerHints: historyFooterHints({ periodFocused: this.historyPeriodFocused, paged: false }),
      };
    }
    const scrolled = scrollBodyLines({
      lines: body,
      offset: this.historyScroll,
      budgetRows: budget,
      maxWidth: panelContentWidth(width),
    });
    this.historyScroll = scrolled.offset;
    this.historyPageRows = scrolled.pageSize;
    return {
      ...spec,
      body: scrolled.lines,
    };
  }

  /** Keys the history tab owns: down reaches the period, up returns, arrows and Enter step it. */
  private handleHistoryKey(key: KeyEventData): boolean {
    if ((key.name === "pageup" || key.name === "pagedown") && this.historyPageRows > 0) {
      this.historyScroll += key.name === "pagedown" ? this.historyPageRows : -this.historyPageRows;
      this.ctx?.requestRender();
      return true;
    }
    if (!this.historyPeriodFocused) {
      if (key.name !== "down" || key.ctrl || key.meta) return false;
      this.historyPeriodFocused = true;
      this.ctx?.requestRender();
      return true;
    }
    if (key.name === "up" && !key.ctrl && !key.meta) {
      this.historyPeriodFocused = false;
      this.ctx?.requestRender();
      return true;
    }
    const action = panelKey(key);
    const step =
      pickerStepDirection(key) ?? (action === "confirm" || action === "toggle" ? 1 : null);
    if (step === null) return false;
    this.historyPeriod = stepUsagePeriod(this.historyPeriod, step);
    this.historyScroll = 0;
    this.readHistory();
    return true;
  }

  private historyLoading(): boolean {
    return this.selectedTab === "history" && this.historyReading;
  }

  private historyBody(contentWidth: number): string[] {
    const period = usagePeriod(this.historyPeriod);
    const body = [
      renderPanelRowLine(
        {
          label: "Period",
          value: period.label,
          choices: USAGE_PERIOD_LABELS,
          selected: this.historyPeriodFocused,
        },
        contentWidth,
        ROW_LABEL_WIDTH,
      ),
    ];
    const read = this.historyRead;
    if (read === null || read.period !== this.historyPeriod) {
      return [...body, "", ...readingLines(true, null)];
    }
    const summary = summarizeUsageHistory(read.history.rows, period, read.atMs);
    body.push(
      renderPanelRowLine(
        { label: "Days", value: periodDaysText(summary) },
        contentWidth,
        ROW_LABEL_WIDTH,
      ),
      "",
    );
    if (summary.models.length === 0) {
      body.push(mutedText("No usage recorded in this period."));
    } else {
      pushSection(body, "Totals", historyTotalRows(summary.totals), contentWidth);
      body.push("", boldText("By model"), ...historyModelLines(summary.models, contentWidth));
      if (period.days > 1) {
        body.push("", boldText("By day"), ...historyDayLines(summary.days, contentWidth));
      }
      body.push("", ...wrapProse(PRICE_SOURCE_NOTE, contentWidth).map(mutedText));
    }
    if (!read.history.complete) {
      body.push("", mutedText("Older sessions are still being read; this view fills in."));
    }
    return readingLines(this.historyReading, body);
  }

  private readHistory(): void {
    if (!this.alive || this.selectedTab !== "history") return;
    clearTimeout(this.historyFillTimer);
    const gen = ++this.historyGen;
    const period = this.historyPeriod;
    const atMs = Date.now();
    this.historyReading = true;
    this.ctx?.requestRender();
    void usageHistory(usageHistoryRange(usagePeriod(period), atMs)).then((history) => {
      if (!this.alive || gen !== this.historyGen) return;
      this.historyRead = { period, atMs, history };
      this.historyReading = false;
      if (!history.complete && this.selectedTab === "history")
        this.historyFillTimer = setTimeout(() => this.readHistory(), HISTORY_FILL_MS);
      this.ctx?.requestRender();
    });
  }

  private async hydrateOffline(): Promise<void> {
    this.offlineFallback = {};
    try {
      const offline = await allTimeUsageByProviderAsync();
      if (!this.alive) return;
      this.offlineFallback = offline;
      const store = appStore.getState().usage.offlineByProvider;
      if (Object.keys(store).length === 0) {
        dispatch({ type: "usage/setOfflineByProvider", value: offline });
      }
      this.ctx?.requestRender();
    } catch {
      // leave store / fallback empty
    }
  }
}

function providerDefaultModel(provider: ProviderId): string {
  const raw = getProviderConfig(provider)?.defaultModelId;
  return typeof raw === "function" ? raw() : (raw ?? "");
}

function boldText(text: string): string {
  return renderTextWithStyles(text, { color: Color.text, bold: true });
}

function mutedText(text: string): string {
  return renderTextWithStyles(text, { color: Color.muted });
}

function pushRoutingSection(body: string[], rows: UsageRow[], width: number): void {
  const room = width - ROW_LABEL_WIDTH - CONTENT_PAD;
  if (rows.every((row) => stringWidth(row.value) <= room)) {
    pushSection(body, "Routing", rows, width);
    return;
  }
  body.push(boldText("Routing"));
  const indent = "    ";
  for (const row of rows) {
    if (row.label) body.push(renderPanelRowLine({ label: row.label }, width, 0));
    const color = row.valueColor ?? Color.muted;
    for (const line of wrapProse(row.value, Math.max(1, width - indent.length))) {
      body.push(indent + renderTextWithStyles(line, { color }));
    }
  }
}

function pushSection(body: string[], title: string, rows: UsageRow[], contentWidth: number): void {
  body.push(boldText(title));
  for (const row of rows) {
    body.push(renderPanelRowLine(row, contentWidth, ROW_LABEL_WIDTH));
  }
}

function narrowProps(props: unknown): UsagePanelProps {
  if (!isRecord(props)) return {};
  const out: UsagePanelProps = {};
  if (typeof props.command === "string") out.command = props.command;
  const initial = props.initialTab;
  if (
    initial === "general" ||
    initial === "history" ||
    initial === "per_provider" ||
    initial === "current" ||
    isProviderId(initial)
  ) {
    out.initialTab = initial;
  }
  return out;
}

export function createUsagePanel(close: () => void, props?: unknown): StringViewPanel {
  return new UsagePanel(close, props);
}

/** `/status` opens the usage panel on its account-wide tab. */
export function createStatusPanel(close: () => void): StringViewPanel {
  return new UsagePanel(close, { command: "/status", initialTab: "general" });
}

/** `/stats` opens the usage panel on the current-session tab. */
export function createStatsPanel(close: () => void): StringViewPanel {
  return new UsagePanel(close, { command: "/stats", initialTab: "current" });
}
