import { setModelFeedback } from "@/commands/index.ts";
import { extraSignInSupport } from "@/engine/accounts/login.ts";
import {
  chooseSessionSignIn,
  isSignInRefusal,
  openSessionSignInId,
  REMOVED_SIGN_IN_LABEL,
} from "@/engine/accounts/session-sign-in.ts";
import { getActiveSessionId } from "@/engine/background/tasks/output-files.ts";
import { getProviderConfig, listProviderChoices } from "@/engine/contract/registry.ts";
import {
  availableModelsForProvider,
  defaultEffortForModel,
  defaultModelForProvider,
  effortLevelsForModel,
  findModel,
  modelDisplayWithContext,
  providerOffersModel,
} from "@/engine/model/catalog.ts";
import { bedrockCatalog } from "@/engine/providers/aws-bedrock/catalog.ts";
import { googleCloudCatalog } from "@/engine/providers/google-cloud/catalog.ts";
import type { Session } from "@/engine/session/record/state.ts";
import { saveSessionSignIns } from "@/engine/session/released-sign-ins.ts";
import { fastModeForProvider, loadConfigSync, updateConfig } from "@/kernel/config/config.ts";
import { type ProviderId, providerDisplayName } from "@/kernel/std/types/provider-ids.ts";
import {
  type CredentialsBundle,
  credentialSlugFor,
  deleteFor,
  firstLoggedProvider,
  hasConfiguredProviderCredential,
  loadAll,
  type ProviderSlug,
} from "@/kernel/storage/credentials.ts";
import { type Broker, getProcessBroker, reduce } from "@/store/app-store/broker.ts";
import { dispatch } from "@/store/app-store/index.ts";
import { authorizeModelSwitch, modelSwitchContext } from "@/store/model-switch/index.ts";
import { overlayStack } from "@/store/overlay-stack/index.ts";
import { recordPanelCommitRef } from "@/store/turn-run/index.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { stringWidth } from "@/terminal-runtime/text/cell-width.js";
import { renderTextWithStyles } from "@/terminal-runtime/text/color-codes.js";
import { listSelectKey } from "@/ui/chrome/list-select-keys.ts";
import { isCtrlC } from "@/ui/chrome/panel-keys.ts";
import { searchKeyTransition } from "@/ui/chrome/panel-search.ts";
import { providerSignInName } from "@/ui/chrome/sign-in-name.ts";
import { readStringViewBrokerState } from "@/ui/chrome/status/string-view-state.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type ListPanelSpec,
  listPanelPageSize,
  type PanelRowSpec,
  renderListPanel,
} from "@/ui/chrome/string-view-panel.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { Color, Glyph } from "@/ui/theme/theme.ts";

type Phase = "models" | "providers";

/** The running session, whose sign-in of a provider a pick switches. */
export interface ModelPanelProps {
  session: Session;
  broker: Pick<Broker, "read">;
}

/**
 * One entry of the provider list: a provider's standard sign-in, or one of its
 * extra sign-ins, listed right after it. Picking a model under an entry switches
 * the running session to that sign-in; an extra sign-in that cannot be used is
 * listed but locked.
 */
interface ProviderSlot {
  provider: ProviderId;
  /** The extra sign-in's id; null for the standard sign-in. */
  signIn: string | null;
  number: number | null;
  /** The person's own label, shown dim beside the name. */
  label?: string;
  usable: boolean;
  /** Why this session cannot take the entry: a short form for its row and the sentence. */
  locked?: { row: string; sentence: string };
}

function slotKey(slot: Pick<ProviderSlot, "provider" | "signIn">): string {
  return `${slot.provider}:${slot.signIn ?? "standard"}`;
}

function slotName(slot: Pick<ProviderSlot, "provider" | "number">): string {
  return providerSignInName(slot.provider, slot.number);
}

function compareAlphabetical(a: string, b: string): number {
  return a.localeCompare(b, "en", { sensitivity: "base", numeric: true });
}

/**
 * The provider entries, signed-in providers first and alphabetically within each
 * group, with each provider's extra sign-ins kept right after its standard one.
 */
function providerSlots(bundle: CredentialsBundle | null): ProviderSlot[] {
  const groups = listProviderChoices().map(({ id, name }) => {
    const standardSignedIn = hasConfiguredProviderCredential(bundle, id);
    const extras: ProviderSlot[] = [];
    for (const entry of extraSignInSupport(id)?.list() ?? []) {
      const slot: ProviderSlot = {
        provider: id,
        signIn: entry.id,
        number: entry.number,
        ...(entry.ownLabel ? { label: entry.label } : {}),
        usable: entry.usable,
      };
      if (entry.unusable)
        slot.locked = { row: entry.unusable.reason, sentence: entry.unusable.text };
      extras.push(slot);
    }
    return {
      name,
      signedIn: standardSignedIn || extras.some((slot) => slot.usable),
      slots: [{ provider: id, signIn: null, number: null, usable: true }, ...extras],
    };
  });
  groups.sort((a, b) => {
    if (a.signedIn !== b.signedIn) return a.signedIn ? -1 : 1;
    return compareAlphabetical(a.name, b.name);
  });
  return groups.flatMap((group) => group.slots);
}

function verifiedCatalog(provider: ProviderId) {
  if (provider === "aws-bedrock") return bedrockCatalog;
  if (provider === "google-cloud") return googleCloudCatalog;
  return null;
}

type ModelRowEntry =
  | { kind: "retry"; id: string; label: string }
  | { kind: "model"; id: string; label: string; active: boolean }
  | { kind: "logout"; id: string; label: string; provider: ProviderSlug }
  | { kind: "login"; id: string; label: string; provider: ProviderId }
  | { kind: "change_provider"; id: string; label: string }
  | { kind: "openai_config"; id: string; label: string }
  | { kind: "openai_delete"; id: string; label: string; provider: "openai" };

const CATALOG = {
  findModel,
  effortLevelsForModel,
  defaultEffortForModel,
  defaultModelForProvider,
};

const MODEL_SEARCH_THRESHOLD = 10;

/**
 * Model picker on the string model. Lists the current display-provider's models
 * (context-window suffix + active mark), with a two-phase models↔providers flip
 * (Change provider → pick → return to that provider's models). Enter applies a
 * model (broker set_route + persist defaults) or opens login when the provider
 * has no credentials; Escape backs out of the provider list or closes.
 */
class ModelPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private phase: Phase = "models";
  private cursor = 0;
  private displayProvider: ProviderId;
  /** The sign-in whose models are listed: the session's own sign-in of the provider. */
  private displaySignIn: string | null;
  private bundle: CredentialsBundle | null = null;
  private actionMessage: string | null = null;
  /** The sign-out or delete row a first Enter armed; moving off it disarms. */
  private confirming: string | null = null;
  private cancelled = false;
  private routeRequest = 0;
  /** Rows the last frame showed at once; the page keys step by this. */
  private pageRows = 1;
  private searchQuery = "";
  private searchFocused = false;
  private searchCursor: number | undefined;
  private autoFocusSearch = true;
  private catalogRequest = 0;
  private catalogStatus: "idle" | "loading" | "failed" = "idle";

  constructor(
    private readonly close: () => void,
    private readonly running: ModelPanelProps | undefined,
  ) {
    this.displayProvider = readStringViewBrokerState().provider;
    this.displaySignIn = openSessionSignInId(getActiveSessionId() ?? "", this.displayProvider);
  }

  private displaySlot(): ProviderSlot | undefined {
    return providerSlots(this.bundle).find(
      (slot) =>
        slotKey(slot) === slotKey({ provider: this.displayProvider, signIn: this.displaySignIn }),
    );
  }

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.cancelled = false;
    void loadAll().then((bundle) => {
      if (this.cancelled) return;
      this.bundle = bundle;
      this.maybeRefreshCatalog();
      this.ctx?.requestRender();
    });
    ctx.requestRender();
  }

  private maybeRefreshCatalog(): void {
    const ticket = ++this.catalogRequest;
    const catalog = verifiedCatalog(this.displayProvider);
    this.catalogStatus = "idle";
    if (!catalog || !this.providerReady(this.displayProvider)) return;
    this.catalogStatus = "loading";
    this.ctx?.requestRender();
    void catalog.refresh().then((success) => {
      if (this.cancelled || ticket !== this.catalogRequest) return;
      this.catalogStatus = success ? "idle" : "failed";
      this.ctx?.requestRender();
    });
  }

  private resetSearch(): void {
    this.searchQuery = "";
    this.searchFocused = false;
    this.searchCursor = undefined;
  }

  private modelSearchActive(allRows: readonly ModelRowEntry[]): boolean {
    if (this.phase !== "models") return false;
    if (this.searchFocused || this.searchQuery.length > 0) return true;
    const modelCount = allRows.filter((row) => row.kind === "model").length;
    return modelCount >= MODEL_SEARCH_THRESHOLD;
  }

  private filterModelRows(rows: readonly ModelRowEntry[]): ModelRowEntry[] {
    const query = this.searchQuery.trim().toLowerCase();
    if (!query) return [...rows];
    return rows.filter((row) => {
      if (row.kind !== "model") return true;
      const modelId = row.id.startsWith("model:") ? row.id.slice("model:".length) : row.id;
      return row.label.toLowerCase().includes(query) || modelId.toLowerCase().includes(query);
    });
  }

  unmount(): void {
    this.cancelled = true;
    this.ctx = undefined;
  }

  render(width: number): string[] {
    if (this.phase === "providers") {
      return this.renderProviders(width);
    }
    return this.renderModels(width);
  }

  handleKey(key: KeyEventData): boolean | void {
    if (isCtrlC(key)) {
      if (this.phase === "models" && this.searchQuery.length > 0) {
        this.searchQuery = "";
        this.searchCursor = 0;
        this.cursor = 0;
        this.ctx?.requestRender();
        return true;
      }
      this.close();
      return true;
    }

    if (this.phase === "models") {
      const allRows = this.slotModels(this.displayProvider, readStringViewBrokerState().model);
      if (this.modelSearchActive(allRows)) {
        if (this.autoFocusSearch) {
          this.searchFocused = true;
          this.autoFocusSearch = false;
        }
        if (!this.searchFocused && key.name === "up" && this.cursor === 0) {
          this.searchFocused = true;
          this.confirming = null;
          this.actionMessage = null;
          this.ctx?.requestRender();
          return;
        }
        const next = searchKeyTransition({
          state: {
            focused: this.searchFocused,
            query: this.searchQuery,
            ...(this.searchCursor !== undefined ? { cursorOffset: this.searchCursor } : {}),
          },
          key,
          policy: "slash-only",
          atListTop: this.cursor === 0,
        });
        if (next !== undefined) {
          const queryChanged = next.state.query !== this.searchQuery;
          this.searchFocused = next.state.focused;
          this.searchQuery = next.state.query;
          this.searchCursor = next.state.cursorOffset;
          if (this.searchFocused && this.confirming !== null) {
            this.confirming = null;
            this.actionMessage = null;
          }
          if (queryChanged || next.exitTo === "list") this.cursor = 0;
          this.ctx?.requestRender();
          return;
        }
        if (this.searchFocused) return;
      }
    }

    const action = listSelectKey(key, {
      cursor: this.cursor,
      count: this.rowCount(),
      pageSize: this.pageRows,
    });
    if (action !== undefined) {
      const moved = action.cursor !== this.cursor;
      this.cursor = action.cursor;
      this.autoFocusSearch = false;
      if (moved && this.confirming !== null) {
        this.confirming = null;
        this.actionMessage = null;
      }
      this.ctx?.requestRender();
      if (action.activate) this.activate();
      return;
    }
    // The session pick applies the route and leaves the config alone.
    if (!key.ctrl && !key.meta && key.sequence === "s" && this.phase === "models") {
      this.selectForSession();
      return;
    }
    switch (key.name) {
      case "return":
        this.activate();
        return;
      case "escape":
        if (this.phase === "models" && this.searchQuery.length > 0) {
          this.resetSearch();
          this.cursor = 0;
          this.ctx?.requestRender();
          return;
        }
        if (this.phase === "providers") {
          this.phase = "models";
          this.cursor = 0;
          this.ctx?.requestRender();
          return;
        }
        this.close();
        return;
    }
  }

  private providerReady(provider: ProviderId): boolean {
    if (this.displaySignIn !== null && provider === this.displayProvider)
      return this.displaySlot()?.usable === true;
    return hasConfiguredProviderCredential(this.bundle, provider);
  }

  /** The models of the listed sign-in: an extra sign-in lists those it can use. */
  private slotModels(provider: ProviderId, activeModel: string): ModelRowEntry[] {
    const ready = this.providerReady(provider);
    const rows = modelRows(provider, activeModel, ready);
    if (ready && this.catalogStatus === "failed") {
      const index = rows.findIndex((row) => row.kind === "change_provider");
      rows.splice(index, 0, { kind: "retry", id: "retry", label: "Retry loading models" });
    }
    const id = this.displaySignIn;
    if (id === null) return rows;
    const support = extraSignInSupport(provider);
    return rows.filter(
      (row) =>
        row.kind === "change_provider" ||
        row.kind === "login" ||
        (row.kind === "model" &&
          support?.modelAvailable(id, row.id.slice("model:".length)) === true),
    );
  }

  private renderModels(width: number): string[] {
    const broker = readStringViewBrokerState();
    const provider = this.displayProvider;
    const allRows = this.slotModels(provider, broker.model);
    const searchActive = this.modelSearchActive(allRows);
    if (this.autoFocusSearch && searchActive) {
      this.searchFocused = true;
      this.autoFocusSearch = false;
    }
    const rows = searchActive ? this.filterModelRows(allRows) : allRows;
    this.cursor = clampCursor(this.cursor, rows.length);

    const totalModels = allRows.filter((row) => row.kind === "model").length;
    const shownModels = rows.filter((row) => row.kind === "model").length;
    const items = rows.map((row) => modelRowToItem(row));
    const footerHints: [string, string][] = this.searchFocused
      ? [
          ["type", "filter"],
          ["↓/Enter", "list"],
          ["Esc", this.searchQuery.length > 0 ? "clear" : "list"],
        ]
      : [
          ["↑↓", "navigate"],
          ...(searchActive
            ? ([
                ["/", "search"],
                ["PgUp/PgDn", "page"],
              ] as [string, string][])
            : []),
          ["Enter", "select"],
          ["s", "this session only"],
          ["Esc", "close"],
        ];
    const slot = this.displaySlot();
    const title =
      !slot && this.displaySignIn !== null
        ? `${providerDisplayName(provider)} · ${REMOVED_SIGN_IN_LABEL}`
        : providerSignInName(provider, slot?.number ?? null);
    const trimmedQuery = this.searchQuery.trim();
    const countPrefix = searchActive
      ? [
          renderTextWithStyles(
            trimmedQuery.length > 0
              ? `${shownModels} of ${totalModels} models`
              : `${totalModels} models`,
            { color: Color.muted },
          ),
          ...(shownModels === 0 && trimmedQuery.length > 0
            ? [
                renderTextWithStyles(`No models match "${trimmedQuery}"`, {
                  color: Color.muted,
                }),
              ]
            : []),
          "",
        ]
      : undefined;
    const spec: ListPanelSpec = {
      command: "/model",
      title,
      items,
      cursor: this.cursor,
      listFocused: !this.searchFocused,
      maxRows: this.terminalRows(),
      emptyLabel: `No models registered for ${providerDisplayName(provider)}`,
      footerHints,
      rowWidth: 48,
      ...(countPrefix !== undefined ? { bodyPrefix: countPrefix } : {}),
      ...(searchActive
        ? {
            search: {
              query: this.searchQuery,
              placeholder: "Search models…",
              focused: this.searchFocused,
              ...(this.searchCursor !== undefined ? { cursorOffset: this.searchCursor } : {}),
            },
            searchMarginTop: 1,
            searchMarginBottom: 0,
          }
        : {}),
    };
    if (this.actionMessage !== null) {
      spec.subtitle = this.actionMessage;
    } else if (this.catalogStatus === "loading") {
      spec.subtitle = "Loading available models…";
    } else if (this.catalogStatus === "failed" && this.providerReady(provider)) {
      spec.subtitle = totalModels
        ? "Refresh failed. Showing cached models."
        : "No models verified.";
    }
    this.pageRows = listPanelPageSize(spec, width);
    return renderListPanel(spec, width);
  }

  private renderProviders(width: number): string[] {
    const broker = readStringViewBrokerState();
    const sessionId = getActiveSessionId();
    const slots = providerSlots(this.bundle);
    this.cursor = clampCursor(this.cursor, slots.length);

    const items = slots.map((slot) => {
      const signedIn =
        slot.signIn === null
          ? hasConfiguredProviderCredential(this.bundle, slot.provider)
          : slot.usable;
      const item: PanelRowSpec & { id: string } = {
        id: slotKey(slot),
        label: slotName(slot),
        active:
          slot.provider === broker.provider &&
          slot.signIn ===
            (sessionId === null ? null : openSessionSignInId(sessionId, slot.provider)),
      };
      if (slot.label !== undefined) {
        const suffix = ` ${slot.label}`;
        item.labelSuffix = renderTextWithStyles(suffix, { color: Color.muted });
        item.labelSuffixWidth = stringWidth(suffix);
      }
      if (slot.locked) {
        item.muted = true;
        item.value = slot.locked.row;
      } else if (signedIn) {
        item.value = `· ${Glyph.checkThin}`;
        item.valueColor = Color.success;
      }
      return item;
    });

    const spec: ListPanelSpec = {
      command: "/model",
      title: "Choose a provider",
      items,
      cursor: this.cursor,
      maxRows: this.terminalRows(),
      footerHints: [
        ["↑↓", "navigate"],
        ["Enter", "select"],
        ["Esc", "back"],
      ],
      rowWidth: 42,
    };
    if (this.actionMessage !== null) spec.subtitle = this.actionMessage;
    this.pageRows = listPanelPageSize(spec, width);
    return renderListPanel(spec, width);
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }

  private rowCount(): number {
    return this.phase === "providers"
      ? providerSlots(this.bundle).length
      : this.currentModelRows().length;
  }

  private currentModelRows(): ModelRowEntry[] {
    const allRows = this.slotModels(this.displayProvider, readStringViewBrokerState().model);
    return this.modelSearchActive(allRows) ? this.filterModelRows(allRows) : allRows;
  }

  /** `s`: route the session to the highlighted model without writing the default. */
  private selectForSession(): void {
    const provider = this.displayProvider;
    const row = this.currentModelRows()[this.cursor];
    if (row === undefined || row.kind !== "model") return;
    if (!this.providerReady(provider)) return;
    const modelId = row.id.startsWith("model:") ? row.id.slice("model:".length) : row.id;
    this.applyModelSelection(provider, modelId, false);
  }

  private activate(): void {
    if (this.phase === "providers") {
      const slot = providerSlots(this.bundle)[this.cursor];
      if (!slot) return;
      if (slot.locked) {
        this.actionMessage = slot.locked.sentence;
        this.ctx?.requestRender();
        return;
      }
      this.displayProvider = slot.provider;
      this.displaySignIn = slot.signIn;
      this.phase = "models";
      this.cursor = 0;
      this.actionMessage = null;
      this.resetSearch();
      this.autoFocusSearch = true;
      this.maybeRefreshCatalog();
      this.ctx?.requestRender();
      return;
    }

    const row = this.currentModelRows()[this.cursor];
    if (!row) return;
    this.activateModelRow(row);
  }

  private activateModelRow(row: ModelRowEntry): void {
    const provider = this.displayProvider;

    if (row.kind === "model") {
      if (!this.providerReady(provider)) {
        this.close();
        overlayStack.open("login", { initialProvider: provider });
        return;
      }
      const modelId = row.id.startsWith("model:") ? row.id.slice("model:".length) : row.id;
      this.applyModelSelection(provider, modelId, true);
      return;
    }

    if (row.kind === "retry") {
      this.cursor = 0;
      this.actionMessage = null;
      this.maybeRefreshCatalog();
      return;
    }

    if (row.kind === "openai_config") {
      this.close();
      overlayStack.open("login", { initialProvider: "openai" });
      return;
    }

    if (row.kind === "login") {
      this.close();
      overlayStack.open("login", { initialProvider: row.provider });
      return;
    }

    if (row.kind === "change_provider") {
      this.phase = "providers";
      this.cursor = 0;
      this.actionMessage = null;
      this.ctx?.requestRender();
      return;
    }

    // Signing out and deleting a config take a second Enter on the same row.
    if (this.confirming !== row.id) {
      this.confirming = row.id;
      this.actionMessage = `Press Enter again to ${row.kind === "openai_delete" ? "delete the OpenAI Custom config" : `sign out of ${providerDisplayName(row.provider)}`}.`;
      this.ctx?.requestRender();
      return;
    }
    this.confirming = null;
    void this.removeProviderCredential(row);
  }

  /**
   * Applies a route. `persist` writes it back as the default for the next session;
   * without it the pick lives and dies with this one, and the feedback says so.
   */
  private applyModelSelection(provider: ProviderId, modelId: string, persist: boolean): void {
    const before = readStringViewBrokerState();
    const ticket = ++this.routeRequest;
    if (before.provider !== provider || before.model !== modelId) {
      const verdict = authorizeModelSwitch(
        modelSwitchContext(before, { provider, model: modelId }, "picker", modelId),
      );
      if (verdict) {
        this.actionMessage = "Checking model switch…";
        this.ctx?.requestRender();
        void verdict
          .then((reason) => {
            if (this.cancelled || ticket !== this.routeRequest) return;
            const current = readStringViewBrokerState();
            if (current.provider !== before.provider || current.model !== before.model) return;
            if (reason) {
              this.actionMessage = reason;
              this.ctx?.requestRender();
              return;
            }
            this.commitModelSelection(provider, modelId, persist);
          })
          .catch((error: unknown) => {
            if (this.cancelled || ticket !== this.routeRequest) return;
            this.actionMessage = error instanceof Error ? error.message : "Model switch failed";
            this.ctx?.requestRender();
          });
        return;
      }
    }
    this.commitModelSelection(provider, modelId, persist);
  }

  private commitModelSelection(provider: ProviderId, modelId: string, persist: boolean): void {
    const running = this.running;
    const switched = running !== undefined && this.switchSignIn(running.session, provider);
    if (switched === null) return;
    const cfg = loadConfigSync();
    const fastMode = fastModeForProvider(cfg, provider);
    const previous = readStringViewBrokerState();
    applyBrokerRoute(provider, modelId, fastMode, "picker");
    if (switched && running)
      void saveSessionSignIns(running.session, running.broker).catch(() => {});
    if (persist) {
      void updateConfig((current) => {
        current.defaultProvider = provider;
        current.defaultModel = modelId;
      });
    }
    if (previous.provider !== provider || previous.model !== modelId) {
      const display = findModel({ provider, model: modelId })?.displayName ?? modelId;
      const feedback = setModelFeedback(display);
      recordPanelCommitRef.current(
        "model",
        persist ? feedback : `${feedback} for this session only`,
      );
    }
    this.close();
  }

  /**
   * A pick switches the session to the listed sign-in of `provider`. Says whether
   * the session changed; null when the sign-in was refused, with why shown.
   */
  private switchSignIn(session: Session, provider: ProviderId): boolean | null {
    try {
      return chooseSessionSignIn(session, provider, this.displaySignIn);
    } catch (error) {
      if (!isSignInRefusal(error)) throw error;
      this.actionMessage = error.message;
      this.ctx?.requestRender();
      return null;
    }
  }

  private async removeProviderCredential(
    selected: Extract<ModelRowEntry, { kind: "logout" | "openai_delete" }>,
  ): Promise<void> {
    const broker = readStringViewBrokerState();
    const isOpenAiDelete = selected.kind === "openai_delete";
    const target = selected.provider;
    const wasActive = broker.provider === target;
    this.actionMessage = isOpenAiDelete ? "Deleting OpenAI Custom config…" : "Logging out…";
    this.ctx?.requestRender();

    try {
      await deleteFor(target);
      if (this.cancelled) return;
      const fresh = await loadAll();
      if (this.cancelled) return;
      this.bundle = fresh;

      if (!wasActive) {
        this.actionMessage = isOpenAiDelete
          ? "OpenAI Custom config deleted."
          : `Logged out from ${providerDisplayName(target)}.`;
        this.ctx?.requestRender();
        return;
      }

      const next = firstLoggedProvider(fresh, target);
      if (!next) {
        this.actionMessage = "Logged out. No provider remaining — opening sign-in.";
        this.ctx?.requestRender();
        this.close();
        overlayStack.open("login");
        return;
      }

      const nextModel = defaultModelForProvider(next);
      const cfg = loadConfigSync();
      applyBrokerRoute(next, nextModel, fastModeForProvider(cfg, next));
      void updateConfig((current) => {
        current.defaultProvider = next;
        current.defaultModel = nextModel;
      });
      const display = findModel({ provider: next, model: nextModel })?.displayName ?? nextModel;
      recordPanelCommitRef.current(
        "model",
        `Logged out from ${providerDisplayName(target)}. ${setModelFeedback(display)}`,
      );
      this.actionMessage = `Logged out. Switched to ${providerDisplayName(next)}.`;
      this.close();
    } catch (err) {
      if (this.cancelled) return;
      this.actionMessage = err instanceof Error ? err.message : String(err);
      this.ctx?.requestRender();
    }
  }
}

/**
 * Apply a {provider, model} route as a pair. Prefer the live process Broker so
 * turn dispatch (`broker.read()`) and the app-store mirror (status line via
 * startBrokerSubscriber) both see the change. Fall back to engine/setSlice when
 * no Broker is bound (unit tests / headless fixtures).
 */
function applyBrokerRoute(
  provider: ProviderId,
  model: string,
  fastMode: boolean,
  source: "picker" | "auto" = "auto",
): void {
  const event = {
    kind: "set_route" as const,
    route: { provider, model },
    source,
    requestedModel: source === "picker" ? model : null,
    fastMode,
  };
  const live = getProcessBroker();
  if (live !== undefined) {
    live.dispatch(event);
    return;
  }
  const next = reduce(readStringViewBrokerState(), event, CATALOG);
  dispatch({
    type: "engine/setSlice",
    key: "broker",
    value: next,
  });
}

function modelRows(
  provider: ProviderId,
  activeModel: string,
  isLoggedIn: boolean,
): ModelRowEntry[] {
  if (!isLoggedIn) {
    if (provider === "openai") {
      return [
        {
          kind: "openai_config",
          id: "openai:configure",
          label: "Configure OpenAI Custom",
        },
        {
          kind: "change_provider",
          id: "change_provider",
          label: "Change provider",
        },
      ];
    }
    return [
      {
        kind: "login",
        id: `login:${provider}`,
        label: `Log in to ${providerDisplayName(provider)}`,
        provider,
      },
      {
        kind: "change_provider",
        id: "change_provider",
        label: "Change provider",
      },
    ];
  }

  const catalog = verifiedCatalog(provider);
  const models = catalog
    ? (catalog.read() ?? []).filter((route) => providerOffersModel(provider, route.id))
    : availableModelsForProvider(provider);
  const baseRows: ModelRowEntry[] =
    !catalog && models.length === 0
      ? [
          {
            kind: "model",
            id: `model:${activeModel}`,
            label: activeModel || "Custom model",
            active: getProviderConfig(provider)?.allowsCustomModel === true,
          },
        ]
      : models
          .map((model) => {
            const label = modelDisplayWithContext({ provider, model: model.id });
            return {
              kind: "model" as const,
              id: `model:${model.id}`,
              label,
              sortKey: label.split(" · ", 1)[0] ?? label,
              active: model.id === activeModel,
            };
          })
          .sort(
            (a, b) =>
              compareAlphabetical(a.sortKey, b.sortKey) ||
              compareAlphabetical(a.label, b.label) ||
              compareAlphabetical(a.id, b.id),
          )
          .map(({ kind, id, label, active }) => ({ kind, id, label, active }));

  if (provider === "openai") {
    return [
      ...baseRows,
      {
        kind: "openai_config",
        id: "openai:change",
        label: "Change config",
      },
      {
        kind: "change_provider",
        id: "change_provider",
        label: "Change provider",
      },
      {
        kind: "openai_delete",
        id: "openai:delete",
        label: "Delete config",
        provider: "openai",
      },
    ];
  }

  return [
    ...baseRows,
    {
      kind: "change_provider",
      id: "change_provider",
      label: "Change provider",
    },
    {
      kind: "logout",
      id: `logout:${provider}`,
      label: "Log out",
      provider: credentialSlugFor(provider),
    },
  ];
}

function modelRowToItem(row: ModelRowEntry): PanelRowSpec & { id: string } {
  if (row.kind === "model") {
    return {
      id: row.id,
      label: row.label,
      active: row.active,
    };
  }

  const color = modelRowColor(row.kind);
  return {
    id: row.id,
    label: row.label,
    styledLabel: renderTextWithStyles(row.label, { color }),
  };
}

function modelRowColor(kind: ModelRowEntry["kind"]) {
  if (kind === "logout" || kind === "openai_delete") return Color.fastMode;
  if (kind === "change_provider") return Color.steel;
  return Color.text;
}

function clampCursor(cursor: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(length - 1, cursor));
}

export function createModelPanel(close: () => void, props?: ModelPanelProps): StringViewPanel {
  return new ModelPanel(close, props);
}
