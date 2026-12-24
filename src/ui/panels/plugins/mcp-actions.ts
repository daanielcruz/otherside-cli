import { gatherPluginMcpServers } from "@/engine/plugins/mcp.ts";
import { mcpServerStatuses } from "@/kernel/mcp/client/registry.ts";
import { disableMcpServer, enableMcpServer } from "@/kernel/mcp/config.ts";
import { dropClient, startOAuthFlow } from "@/kernel/mcp/index.ts";
import { describeMcpError } from "@/kernel/mcp/oauth/errors.ts";
import {
  clearedAuthenticationMessage,
  type McpOutcomeMessage,
} from "@/kernel/mcp/outcome-message.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import {
  clearServerAuthentication,
  initialMenuIndex,
  isRemote,
  type McpServerRow,
  resolveInspection,
  serverMenuOptions,
} from "@/ui/panels/mcp/data.ts";
import { reconnectedMessage } from "@/ui/panels/mcp/outcome-messages.ts";
import type { InstalledItem } from "@/ui/panels/plugins/installed-rows.ts";
import {
  completePluginAction,
  type PanelHost,
  type PanelIo,
  setPanelBusy,
} from "@/ui/panels/plugins/panel-actions-support.ts";
import { withData, withInstalled } from "@/ui/panels/plugins/panel-state.ts";

/**
 * The MCP half of the panel's async side: the standalone server list, detail
 * screens, browser OAuth, enable/disable, and reconnects.
 */
export class McpActions {
  private standaloneReloadKey = 0;

  constructor(
    private readonly host: PanelHost,
    private readonly io: PanelIo,
    private readonly onDataChanged: () => void,
  ) {}

  private report(message: string, isError = false): void {
    completePluginAction(this.host, { message, isError });
  }

  /** Invalidate in-flight loads; the host calls this on unmount. */
  invalidate(): void {
    this.standaloneReloadKey += 1;
  }

  async loadStandaloneMcp(): Promise<void> {
    const key = ++this.standaloneReloadKey;
    const cwd = process.cwd();
    try {
      const [loaded, disabled] = await Promise.all([
        this.io.loadMcpConfig(cwd),
        this.io.loadDisabledMcp(cwd),
      ]);
      if (key !== this.standaloneReloadKey || this.host.isCancelled()) return;
      const items: InstalledItem[] = [];
      for (const name of Object.keys(loaded.config.mcpServers)) {
        if (name.startsWith("plugin:")) continue;
        const enabled = !disabled.has(name);
        const status = enabled ? (mcpServerStatuses([name])[0]?.status ?? "pending") : "disabled";
        items.push({
          type: "mcp",
          id: `mcp:${name}`,
          name,
          scope: loaded.sources[name]?.scope ?? "dynamic",
          status,
          indented: false,
        });
      }
      this.host.setState((state) =>
        withData(state, { disabledMcpNames: disabled, standaloneMcp: items }),
      );
      this.host.requestRender();
    } catch {
      if (key !== this.standaloneReloadKey || this.host.isCancelled()) return;
      this.host.setState((state) => withData(state, { standaloneMcp: [] }));
      this.host.requestRender();
    }
  }

  async openMcpDetail(fullName: string): Promise<void> {
    this.host.setState((state) => withInstalled(state, { mcpMenuIndex: 0 }));
    await this.withMcpRow(fullName, (row) => {
      this.host.setState((state) =>
        withInstalled(state, {
          mcpMenuIndex: initialMenuIndex(serverMenuOptions(row)),
          detail: { kind: "mcp", server: row },
        }),
      );
      this.host.requestRender();
    });
  }

  private async clearMcpAuthentication(server: McpServerRow): Promise<void> {
    setPanelBusy(this.host, `Clearing authentication for ${server.name}…`);
    let message: McpOutcomeMessage;
    try {
      message = clearedAuthenticationMessage(server.name, await clearServerAuthentication(server));
    } finally {
      setPanelBusy(this.host, null);
    }
    if (this.host.isCancelled()) return;
    this.report(message.text, message.isError);
    this.onDataChanged();
    await this.openMcpDetail(server.name);
  }

  async authenticateMcp(fullName: string): Promise<void> {
    if (fullName.startsWith("plugin:")) {
      await this.authenticatePluginMcp(fullName);
      return;
    }
    await this.withMcpRow(fullName, async (row) => {
      const runtimeConfig = expandServerEnvironment(row.config);
      if (!isRemote(runtimeConfig)) {
        this.report(`MCP "${fullName}" does not support browser authentication.`, true);
        return;
      }
      const controller = new AbortController();
      this.host.setAuthAbort(controller);
      setPanelBusy(this.host, `Authorizing ${fullName} — complete in your browser (Esc to cancel)`);
      try {
        const flow = await startOAuthFlow({
          serverName: fullName,
          baseUrl: runtimeConfig.url,
          abortSignal: controller.signal,
          ...(row.inspection.authChallenge ? { challenge: row.inspection.authChallenge } : {}),
          ...(runtimeConfig.oauthScopes ? { scope: runtimeConfig.oauthScopes } : {}),
          ...(runtimeConfig.oauth?.clientId ? { clientId: runtimeConfig.oauth.clientId } : {}),
          ...(runtimeConfig.oauth?.callbackPort
            ? { callbackPort: runtimeConfig.oauth.callbackPort }
            : {}),
        });
        const outcome = await flow.done;
        if (this.host.isCancelled()) return;
        if (outcome.kind === "saved") {
          this.report(`MCP "${fullName}" authorized`);
          this.onDataChanged();
          await this.openMcpDetail(fullName);
        } else {
          this.report(
            `MCP "${fullName}" auth failed: ${describeMcpError(fullName, outcome.reason)}`,
            true,
          );
        }
      } catch (e) {
        if (!this.host.isCancelled()) {
          this.report(`MCP "${fullName}" auth error: ${describeMcpError(fullName, e)}`, true);
        }
      } finally {
        this.host.setAuthAbort(null);
        setPanelBusy(this.host, null);
      }
    });
  }

  async toggleMcpEnabled(fullName: string, currentlyEnabled: boolean): Promise<void> {
    const cwd = process.cwd();
    setPanelBusy(this.host, `${currentlyEnabled ? "Disabling" : "Enabling"} ${fullName}`);
    await this.withMcpRow(fullName, async (row) => {
      await dropClient(row.name, row.config);
    });
    if (this.host.isCancelled()) return;
    await (currentlyEnabled ? disableMcpServer(cwd, fullName) : enableMcpServer(cwd, fullName));
    if (this.host.isCancelled()) return;
    this.host.setState((state) => withData(state, { busy: null }));
    this.onDataChanged();
    const detail = this.host.getState().installed.detail;
    if (detail.kind === "mcp" && detail.server.name === fullName) {
      await this.openMcpDetail(fullName);
    }
    this.report(`${currentlyEnabled ? "Disabled" : "Enabled"} ${fullName}.`);
  }

  async runMcpDetailOption(server: McpServerRow, optionId: string): Promise<void> {
    if (optionId === "tools") {
      this.host.setState((state) =>
        withInstalled(state, { mcpToolsIndex: 0, detail: { kind: "mcp-tools", server } }),
      );
      this.host.requestRender();
      return;
    }
    if (optionId === "authenticate" || optionId === "reauthenticate") {
      await this.authenticateMcp(server.name);
      return;
    }
    if (optionId === "clearAuth") {
      await this.clearMcpAuthentication(server);
      return;
    }
    if (optionId === "reconnect") {
      await this.reconnectMcp(server);
      return;
    }
    if (optionId === "toggle") {
      await this.toggleMcpEnabled(server.name, server.enabled);
    }
  }

  private async withMcpRow(
    fullName: string,
    fn: (row: McpServerRow) => void | Promise<void>,
  ): Promise<void> {
    const cwd = process.cwd();
    const [loaded, disabled] = await Promise.all([
      this.io.loadMcpConfig(cwd),
      this.io.loadDisabledMcp(cwd),
    ]);
    if (this.host.isCancelled()) return;
    const config = loaded.config.mcpServers[fullName];
    if (!config) {
      this.report(`MCP server not found: ${fullName}`, true);
      return;
    }
    const enabled = !disabled.has(fullName);
    const source = loaded.sources[fullName];
    const inspection = await resolveInspection(fullName, config, enabled, false);
    if (this.host.isCancelled()) return;
    await fn({
      name: fullName,
      config,
      ...(source ? { source } : {}),
      enabled,
      inspection,
    });
  }

  private async authenticatePluginMcp(serverName: string): Promise<void> {
    const config = gatherPluginMcpServers()[serverName];
    if (!config || (config.type !== "http" && config.type !== "sse")) {
      this.report(`MCP "${serverName}" does not support browser authentication.`, true);
      return;
    }
    const runtimeConfig = expandServerEnvironment(config);
    if (!isRemote(runtimeConfig)) return;
    const controller = new AbortController();
    this.host.setAuthAbort(controller);
    setPanelBusy(this.host, `Authorizing ${serverName} — complete in your browser (Esc to cancel)`);
    try {
      const flow = await startOAuthFlow({
        serverName,
        baseUrl: runtimeConfig.url,
        abortSignal: controller.signal,
        ...(runtimeConfig.oauthScopes ? { scope: runtimeConfig.oauthScopes } : {}),
        ...(runtimeConfig.oauth?.clientId ? { clientId: runtimeConfig.oauth.clientId } : {}),
        ...(runtimeConfig.oauth?.callbackPort
          ? { callbackPort: runtimeConfig.oauth.callbackPort }
          : {}),
      });
      const outcome = await flow.done;
      if (this.host.isCancelled()) return;
      if (outcome.kind === "saved") {
        this.report(`MCP "${serverName}" authorized`);
        this.onDataChanged();
      } else {
        this.report(
          `MCP "${serverName}" auth failed: ${describeMcpError(serverName, outcome.reason)}`,
          true,
        );
      }
    } catch (e) {
      if (!this.host.isCancelled()) {
        this.report(`MCP "${serverName}" auth error: ${describeMcpError(serverName, e)}`, true);
      }
    } finally {
      this.host.setAuthAbort(null);
      setPanelBusy(this.host, null);
    }
  }

  private async reconnectMcp(row: McpServerRow): Promise<void> {
    setPanelBusy(this.host, `Reconnecting to ${row.name}`);
    await dropClient(row.name, row.config);
    const inspection = await resolveInspection(row.name, row.config, row.enabled, false);
    if (this.host.isCancelled()) return;
    this.host.setState((state) =>
      withInstalled(withData(state, { busy: null }), {
        detail: { kind: "mcp", server: { ...row, inspection } },
      }),
    );
    const message = reconnectedMessage({ serverName: row.name, config: row.config, inspection });
    this.report(message.text, message.isError);
    this.onDataChanged();
  }
}
