import { redactMcpText } from "@/kernel/mcp/display.ts";
import { dropClient, refreshMcpTools } from "@/kernel/mcp/index.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import { wrapIndex } from "@/kernel/std/math.ts";
import type { KeyEventData } from "@/terminal-runtime/input/key-decoder.js";
import type { StringViewContext } from "@/terminal-runtime/string-view/component.js";
import { panelKey } from "@/ui/chrome/panel-keys.ts";
import { SPINNER_FRAME_MS } from "@/ui/chrome/progress/index.ts";
import {
  FALLBACK_TERMINAL_ROWS,
  type ScrollBodyResult,
  scrollKeyAction,
} from "@/ui/chrome/string-view-panel.ts";
import { writeTextToClipboard } from "@/ui/input/paste/clipboard.ts";
import { renderMcpAuth } from "@/ui/panels/mcp/auth-view.ts";
import {
  handleMcpAuthKey,
  initialMcpAuthState,
  type McpAuthOutcome,
  type McpAuthState,
  startMcpAuthentication,
} from "@/ui/panels/mcp/authentication.ts";
import { type McpActionOutcome, runConnectionAction } from "@/ui/panels/mcp/connection-actions.ts";
import {
  groupServerRows,
  hasStoredSignIn,
  initialMenuIndex,
  isRemote,
  loadMcpRows,
  type McpMenuOption,
  type McpServerRow,
  resolveInspection,
  serverMenuOptions,
} from "@/ui/panels/mcp/data.ts";
import { renderMcpList } from "@/ui/panels/mcp/list.ts";
import { authenticatedMessage } from "@/ui/panels/mcp/outcome-messages.ts";
import { type McpServerBusy, renderMcpServerDetail } from "@/ui/panels/mcp/server-detail.ts";
import { renderMcpToolDetail, renderMcpToolsList } from "@/ui/panels/mcp/tools.ts";
import type { StringViewPanel } from "@/ui/panels/string-view-types.ts";
import { publishPanelTranscriptLine } from "@/ui/panels/transcript-feedback.ts";

type View = "list" | "server" | "tools" | "tool" | "auth";

/**
 * MCP server manager on the string model. Lists configured servers (grouped by
 * project/local/user/built-in order) with live inspection status; Enter opens a
 * server detail with trust/auth/reconnect/enable-disable actions and a tools drill-
 * down. OAuth paste-auth is supported for remote servers that need it.
 */
class McpPanel implements StringViewPanel {
  private ctx: StringViewContext | undefined;
  private loading = true;
  private error: string | null = null;
  private rows: McpServerRow[] = [];
  private reloadKey = 0;
  private cancelled = false;

  private view: View = "list";
  private serverIndex = 0;
  private menuIndex = 0;
  private toolIndex = 0;
  private detailToolIndex = 0;
  private scrollOffset = 0;
  private maxScrollOffset = 0;
  private scrollPageRows = 1;
  private busy: McpServerBusy | null = null;
  /** Why the last action on the open server failed; shown above its menu until the next action. */
  private serverError: string | null = null;

  private auth: McpAuthState | null = null;
  private authAbort: AbortController | null = null;
  private authSubmit: ((input: string) => void) | null = null;
  private authSeq = 0;
  private spinner: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly close: () => void) {}

  mount(ctx: StringViewContext): void {
    this.ctx = ctx;
    this.cancelled = false;
    this.reload();
    ctx.requestRender();
  }

  unmount(): void {
    this.cancelled = true;
    this.authSeq += 1;
    this.authAbort?.abort();
    this.authAbort = null;
    this.authSubmit = null;
    this.stopSpinner();
    this.ctx = undefined;
  }

  render(width: number): string[] {
    const ordered = this.orderedRows();
    this.clampIndices(ordered);

    switch (this.view) {
      case "server": {
        const server = ordered[this.serverIndex];
        if (!server) return this.renderList(width);
        return renderMcpServerDetail({
          server,
          width,
          terminalRows: this.terminalRows(),
          busy: this.busy,
          error: this.serverError,
          menuIndex: this.menuIndex,
          scrollOffset: this.scrollOffset,
          onScrollState: (state) => this.recordScrollState(state),
        });
      }
      case "tools": {
        const server = ordered[this.serverIndex];
        if (!server) return this.renderList(width);
        return renderMcpToolsList({
          server,
          width,
          toolIndex: this.toolIndex,
          terminalRows: this.terminalRows(),
        });
      }
      case "tool": {
        const server = ordered[this.serverIndex];
        const tool = server?.inspection.tools[this.detailToolIndex];
        if (!server || !tool) return this.renderList(width);
        return renderMcpToolDetail({
          server,
          tool,
          width,
          terminalRows: this.terminalRows(),
          scrollOffset: this.scrollOffset,
          onScrollState: (state) => this.recordScrollState(state),
        });
      }
      case "auth":
        if (!this.auth) return this.renderList(width);
        return renderMcpAuth(this.auth, width, undefined, {
          terminalRows: this.terminalRows(),
          scrollOffset: this.scrollOffset,
          onScrollState: (state) => this.recordScrollState(state),
        });
      default:
        return this.renderList(width);
    }
  }

  handleKey(key: KeyEventData): void {
    if (this.busy) {
      if (panelKey(key) === "close") this.close();
      return;
    }

    if (panelKey(key) === "close") {
      this.cancelView();
      return;
    }

    if (this.view === "auth") {
      this.handleAuthKey(key);
      return;
    }

    const ordered = this.orderedRows();
    this.clampIndices(ordered);
    if (this.loading || ordered.length === 0) {
      if (key.name === "left") this.close();
      return;
    }

    if (this.view === "list") {
      this.handleListKey(key, ordered);
      return;
    }

    const server = ordered[this.serverIndex];
    if (!server) return;

    if (this.view === "server") {
      this.handleServerKey(key, server);
      return;
    }
    if (this.view === "tools") {
      this.handleToolsKey(key, server);
      return;
    }
    if (this.view === "tool") {
      const nextScroll = scrollKeyAction(key, {
        offset: this.scrollOffset,
        maxOffset: this.maxScrollOffset,
        pageSize: this.scrollPageRows,
      });
      if (nextScroll !== undefined) {
        this.scrollOffset = nextScroll;
        this.ctx?.requestRender();
        return;
      }
      if (key.name === "left") {
        this.resetScroll();
        this.view = "tools";
        this.ctx?.requestRender();
      }
    }
  }

  private recordScrollState(state: ScrollBodyResult): void {
    this.scrollOffset = state.offset;
    this.maxScrollOffset = state.maxOffset;
    this.scrollPageRows = state.pageSize;
  }

  private resetScroll(): void {
    this.scrollOffset = 0;
    this.maxScrollOffset = 0;
  }

  private handleListKey(key: KeyEventData, ordered: McpServerRow[]): void {
    switch (key.name) {
      case "up":
        this.serverIndex = wrapIndex(this.serverIndex - 1, ordered.length);
        this.ctx?.requestRender();
        return;
      case "down":
        this.serverIndex = wrapIndex(this.serverIndex + 1, ordered.length);
        this.ctx?.requestRender();
        return;
      case "return":
        this.menuIndex = initialMenuIndex(serverMenuOptions(ordered[this.serverIndex]));
        this.resetScroll();
        this.view = "server";
        this.ctx?.requestRender();
        return;
      case "left":
        this.close();
        return;
    }
  }

  private handleServerKey(key: KeyEventData, server: McpServerRow): void {
    const nextScroll = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.scrollPageRows,
      pageOnly: true,
    });
    if (nextScroll !== undefined) {
      this.scrollOffset = nextScroll;
      this.ctx?.requestRender();
      return;
    }
    const options = serverMenuOptions(server);
    switch (key.name) {
      case "up":
        this.menuIndex = wrapIndex(this.menuIndex - 1, options.length);
        this.ctx?.requestRender();
        return;
      case "down":
        this.menuIndex = wrapIndex(this.menuIndex + 1, options.length);
        this.ctx?.requestRender();
        return;
      case "return": {
        const option = options[this.menuIndex];
        if (option) void this.runServerAction(server, option);
        return;
      }
      case "left":
        this.resetScroll();
        this.returnToList();
        return;
    }
  }

  private handleToolsKey(key: KeyEventData, server: McpServerRow): void {
    const tools = server.inspection.tools;
    switch (key.name) {
      case "up":
        this.toolIndex = wrapIndex(this.toolIndex - 1, tools.length);
        this.ctx?.requestRender();
        return;
      case "down":
        this.toolIndex = wrapIndex(this.toolIndex + 1, tools.length);
        this.ctx?.requestRender();
        return;
      case "return":
        if (tools[this.toolIndex]) {
          this.detailToolIndex = this.toolIndex;
          this.resetScroll();
          this.view = "tool";
          this.ctx?.requestRender();
        }
        return;
      case "left":
        this.resetScroll();
        this.view = "server";
        this.ctx?.requestRender();
        return;
    }
  }

  private handleAuthKey(key: KeyEventData): void {
    const nextScroll = scrollKeyAction(key, {
      offset: this.scrollOffset,
      maxOffset: this.maxScrollOffset,
      pageSize: this.scrollPageRows,
      pageOnly: true,
    });
    if (nextScroll !== undefined) {
      this.scrollOffset = nextScroll;
      this.ctx?.requestRender();
      return;
    }
    if (isCopyKey(key) && this.auth?.url) {
      this.copyAuthUrl(this.auth.url);
      return;
    }
    handleMcpAuthKey({
      key,
      auth: this.auth,
      submit: this.authSubmit,
      setAuth: (auth) => this.setAuth(auth),
      cancel: () => this.cancelAuth(),
    });
  }

  private renderList(width: number): string[] {
    return renderMcpList({
      rows: this.rows,
      loading: this.loading,
      error: this.error,
      serverIndex: this.serverIndex,
      terminalRows: this.terminalRows(),
      width,
    });
  }

  private terminalRows(): number {
    return this.ctx?.terminalRows?.() ?? FALLBACK_TERMINAL_ROWS;
  }

  private orderedRows(): McpServerRow[] {
    return groupServerRows(this.rows, process.cwd()).flatMap((group) => group.rows);
  }

  private clampIndices(ordered: McpServerRow[]): void {
    if (ordered.length === 0) {
      this.serverIndex = 0;
      this.menuIndex = 0;
      this.toolIndex = 0;
      this.detailToolIndex = 0;
      return;
    }
    this.serverIndex = Math.max(0, Math.min(ordered.length - 1, this.serverIndex));
    const server = ordered[this.serverIndex];
    const options = serverMenuOptions(server);
    this.menuIndex = Math.max(0, Math.min(Math.max(0, options.length - 1), this.menuIndex));
    const tools = server?.inspection.tools ?? [];
    this.toolIndex = Math.max(0, Math.min(Math.max(0, tools.length - 1), this.toolIndex));
    this.detailToolIndex = Math.max(
      0,
      Math.min(Math.max(0, tools.length - 1), this.detailToolIndex),
    );
  }

  private reload(): void {
    const key = ++this.reloadKey;
    const resolved = new Map<string, McpServerRow["inspection"]>();
    this.loading = true;
    this.error = null;
    this.ctx?.requestRender();

    void loadMcpRows((name, inspection) => {
      resolved.set(name, inspection);
      if (key !== this.reloadKey || this.cancelled) return;
      this.rows = this.rows.map((row) => (row.name === name ? { ...row, inspection } : row));
      this.ctx?.requestRender();
    })
      .then((rows) => {
        if (key !== this.reloadKey || this.cancelled) return;
        this.loading = false;
        this.error = null;
        this.rows = rows.map((row) => {
          const inspection = resolved.get(row.name);
          return inspection ? { ...row, inspection } : row;
        });
        this.serverIndex = Math.min(Math.max(0, rows.length - 1), this.serverIndex);
        this.ctx?.requestRender();
      })
      .catch((error: unknown) => {
        if (key !== this.reloadKey || this.cancelled) return;
        this.loading = false;
        this.error = errorMessage(error);
        this.rows = [];
        this.ctx?.requestRender();
      });
  }

  private cancelView(): void {
    if (this.view === "auth") {
      this.cancelAuth();
      return;
    }
    if (this.view === "tool") {
      this.view = "tools";
      this.ctx?.requestRender();
      return;
    }
    if (this.view === "tools") {
      this.view = "server";
      this.ctx?.requestRender();
      return;
    }
    if (this.view === "server") {
      this.returnToList();
      return;
    }
    this.close();
  }

  /** The list is met again from its top, whichever server was open. */
  private returnToList(): void {
    this.serverError = null;
    this.serverIndex = 0;
    this.view = "list";
    this.ctx?.requestRender();
  }

  /** Esc during a sign-in abandons it and returns to the server it was started from. */
  private cancelAuth(): void {
    this.authSeq += 1;
    this.endAuth();
    this.view = "server";
    this.ctx?.requestRender();
  }

  private endAuth(): void {
    this.authAbort?.abort();
    this.authAbort = null;
    this.authSubmit = null;
    this.auth = null;
    this.stopSpinner();
  }

  private isCurrentAuth(sequence: number): boolean {
    return sequence === this.authSeq && !this.cancelled;
  }

  /** Animates the spinner of a sign-in or reconnect screen until it is stopped. */
  private startSpinner(): void {
    this.stopSpinner();
    this.spinner = setInterval(() => this.ctx?.requestRender(), SPINNER_FRAME_MS);
  }

  private stopSpinner(): void {
    if (this.spinner === undefined) return;
    clearInterval(this.spinner);
    this.spinner = undefined;
  }

  private setAuth(auth: McpAuthState): void {
    this.auth = auth;
    this.ctx?.requestRender();
  }

  private copyAuthUrl(url: string): void {
    void writeTextToClipboard(url).then((copied) => {
      if (!copied || this.cancelled || this.auth?.url !== url) return;
      this.setAuth({ ...this.auth, urlCopied: true });
      setTimeout(() => this.clearCopiedAuthUrl(url), 2_000);
    });
  }

  private clearCopiedAuthUrl(url: string): void {
    if (this.cancelled || this.auth?.url !== url) return;
    this.setAuth({ ...this.auth, urlCopied: false });
  }

  /**
   * A server that connected, disconnected, or changed state offers a different set
   * of tools; the set the model is given is rebuilt so it matches what this panel
   * lists, instead of waiting for a restart or a /reload.
   */
  private async refreshModelTools(): Promise<void> {
    try {
      await refreshMcpTools(process.cwd());
    } catch {
      // The panel still shows the server's own state; the next refresh retries.
    }
  }

  private async beginAuth(server: McpServerRow): Promise<void> {
    const config = expandServerEnvironment(server.config);
    if (config.type !== "http" && config.type !== "sse") return;
    const sequence = ++this.authSeq;
    const controller = new AbortController();
    const wasAuthenticated = hasStoredSignIn(server);
    this.authAbort = controller;
    this.authSubmit = null;
    this.serverError = null;
    this.auth = initialMcpAuthState(server.name);
    this.view = "auth";
    this.startSpinner();
    this.ctx?.requestRender();

    await startMcpAuthentication({
      serverName: server.name,
      baseUrl: config.url,
      scope: config.oauthScopes,
      ...(config.oauth?.clientId ? { clientId: config.oauth.clientId } : {}),
      ...(config.oauth?.callbackPort ? { callbackPort: config.oauth.callbackPort } : {}),
      ...(server.inspection.authChallenge ? { challenge: server.inspection.authChallenge } : {}),
      controller,
      sequence,
      isCurrent: (currentSequence) => this.isCurrentAuth(currentSequence),
      setSubmit: (submit) => {
        this.authSubmit = submit;
      },
      setAuth: (auth) => this.setAuth(auth),
      settle: (outcome) => void this.settleAuth(server, sequence, wasAuthenticated, outcome),
    });
  }

  /**
   * A refused sign-in returns to the server with the reason above its menu, ready to
   * retry. A saved one reconnects the server with the new credentials while the
   * sign-in screen stays up, then closes the panel and reports how that went.
   */
  private async settleAuth(
    server: McpServerRow,
    sequence: number,
    wasAuthenticated: boolean,
    outcome: McpAuthOutcome,
  ): Promise<void> {
    if (!this.isCurrentAuth(sequence)) return;
    if (outcome.kind === "failed") {
      this.endAuth();
      this.settleAction({ kind: "server", error: outcome.message });
      return;
    }
    try {
      await dropClient(server.name, server.config);
      const inspection = await resolveInspection(server.name, server.config, server.enabled, false);
      await this.refreshModelTools();
      if (!this.isCurrentAuth(sequence)) return;
      const message = authenticatedMessage({
        serverName: server.name,
        config: server.config,
        inspection,
        wasAuthenticated,
      });
      this.endAuth();
      this.settleAction({ kind: "close", message });
    } catch (error: unknown) {
      if (!this.isCurrentAuth(sequence)) return;
      this.endAuth();
      this.settleAction({
        kind: "server",
        error: redactMcpText(errorMessage(error), server.config),
      });
    }
  }

  /**
   * Lands the panel where a settled action reports, the same moment it settles. A
   * panel already released with Esc still reports under `/mcp` what it would have shown.
   */
  private settleAction(outcome: McpActionOutcome): void {
    this.busy = null;
    this.stopSpinner();
    if (outcome.kind === "close") {
      if (!this.cancelled) this.close();
      publishPanelTranscriptLine("/mcp", outcome.message.text, outcome.message.isError);
      return;
    }
    if (this.cancelled) {
      if (outcome.kind === "server") publishPanelTranscriptLine("/mcp", outcome.error, true);
      return;
    }
    this.serverError = outcome.kind === "server" ? outcome.error : null;
    if (outcome.kind === "list") this.serverIndex = 0;
    this.view = outcome.kind;
    this.reload();
    this.ctx?.requestRender();
  }

  private async runServerAction(server: McpServerRow, option: McpMenuOption): Promise<void> {
    this.serverError = null;
    if (option.id === "tools") {
      this.toolIndex = 0;
      this.detailToolIndex = 0;
      this.view = "tools";
      this.ctx?.requestRender();
      return;
    }
    if (option.id === "authenticate" || option.id === "reauthenticate") {
      if (isRemote(server.config)) await this.beginAuth(server);
      return;
    }
    await runConnectionAction(
      { server, action: option.id },
      {
        start: (busy) => {
          this.busy = busy;
          this.startSpinner();
          this.ctx?.requestRender();
        },
        refreshTools: () => this.refreshModelTools(),
        settle: (outcome) => this.settleAction(outcome),
      },
    );
  }
}

function isCopyKey(key: KeyEventData): boolean {
  return !key.ctrl && !key.meta && (key.sequence === "c" || key.sequence === "C");
}

export function createMcpPanel(close: () => void, _props?: unknown): StringViewPanel {
  return new McpPanel(close);
}
