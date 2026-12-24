import {
  addMcpServer,
  type ConfiguredMcpServer,
  configuredMcpScopes,
  forgetOrphanedSignIns,
  loadMcpConfigChain,
  loadMcpServerStates,
  MCP_CONFIG_SCOPES,
  mcpConfigPath,
  mcpRemovalPath,
  removeMcpServer,
  resetProjectMcpChoices,
  setPluginMcpServersProvider,
  type WritableMcpScope,
} from "@/kernel/mcp/config.ts";
import {
  maskMcpConfig,
  mcpScopeLabel,
  projectChoicesResetReport,
  redactMcpText,
} from "@/kernel/mcp/display.ts";
import { closeAllClients, inspectServer, MCP_HEALTH_TOOLS_TIMEOUT_MS } from "@/kernel/mcp/index.ts";
import { loadOAuthRecord, patchOAuthRecord } from "@/kernel/mcp/oauth/token-store.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { expandServerEnvironment } from "@/kernel/mcp/server-config.ts";
import { addConfiguration, stringOption } from "@/kernel/mcp/server-flags.ts";
import type { TerminalInvocation } from "@/modes/args.ts";
import { readMcpClientSecret } from "./secret.ts";

function writeScope(value = "local"): WritableMcpScope {
  const scope = MCP_CONFIG_SCOPES.find((candidate) => candidate === value);
  if (!scope)
    throw new Error(`Invalid scope: ${value}. Must be one of: ${MCP_CONFIG_SCOPES.join(", ")}`);
  return scope;
}

async function addServer(command: TerminalInvocation, cwd: string): Promise<void> {
  const { config, warnings } = addConfiguration(command);
  for (const warning of warnings) process.stderr.write(warning);
  const scope = writeScope(stringOption(command, "scope"));
  const name = command.positionals[0]!;
  const runtime = expandServerEnvironment(config);
  const clientId =
    runtime.type !== "stdio" && runtime.type !== "ws" ? runtime.oauth?.clientId : undefined;
  const secret = command.options.clientSecret && clientId ? await readMcpClientSecret() : undefined;
  const added = addMcpServer(cwd, { name, config, scope });
  if (secret && clientId) {
    try {
      await patchOAuthRecord(
        name,
        { client: { clientId, clientSecret: secret } },
        oauthEndpoint(config),
      );
    } catch {
      process.stderr.write(
        "Server added, but the client secret could not be stored. Re-run with --client-secret once secure storage is available.\n",
      );
    }
  }
  if (command.action === "add-json") {
    process.stdout.write(`Added ${config.type} MCP server ${name} to ${scope} config\n`);
    return;
  }
  const display = maskMcpConfig(config);
  if (display.type === "stdio") {
    process.stdout.write(
      `Added stdio MCP server ${name} with command: ${display.command} ${display.args.join(" ")} to ${scope} config\n`,
    );
  } else {
    process.stdout.write(
      `Added ${display.type.toUpperCase()} MCP server ${name} with URL: ${display.url} to ${scope} config\n`,
    );
    if (display.headers)
      process.stdout.write(`Headers: ${JSON.stringify(display.headers, null, 2)}\n`);
  }
  process.stdout.write(`File modified: ${added.path}\n`);
}

function missingServer(name: string, rows: ConfiguredMcpServer[]): Error {
  const names = rows.map((row) => row.name).sort();
  return new Error(
    `No MCP server found with name: "${name}". ${names.length ? `Configured servers: ${names.join(", ")}` : "No MCP servers are configured."}`,
  );
}

function oauthEndpoint(config: McpServerConfig): string | undefined {
  const expanded = expandServerEnvironment(config);
  return expanded.type === "http" || expanded.type === "sse" ? expanded.url : undefined;
}

async function storedServerCopies(cwd: string, name: string) {
  return (await loadMcpConfigChain(cwd)).flatMap((entry) => {
    const config = entry.config.mcpServers[name];
    const source = entry.sources[name];
    return config && source ? [{ config, source }] : [];
  });
}

async function removeServer(command: TerminalInvocation, cwd: string): Promise<void> {
  const name = command.positionals[0]!;
  const explicitScope = stringOption(command, "scope");
  const scopes = explicitScope ? [writeScope(explicitScope)] : configuredMcpScopes(cwd, name);
  if (scopes.length === 0) throw missingServer(name, await loadMcpServerStates(cwd));
  if (scopes.length > 1) {
    throw new Error(
      [
        `MCP server "${name}" exists in multiple scopes:`,
        ...scopes.map(
          (scope) => `  - ${mcpScopeLabel(scope)} (${mcpRemovalPath(cwd, name, scope)})`,
        ),
        "",
        "To remove from a specific scope, use:",
        ...scopes.map((scope) => `  otherside mcp remove "${name}" -s ${scope}`),
      ].join("\n"),
    );
  }
  const scope = scopes[0]!;
  const before = await storedServerCopies(cwd, name);
  const paths = removeMcpServer(cwd, { name, scope });
  await forgetOrphanedSignIns(
    cwd,
    name,
    before
      .filter(({ source }) => source.scope === scope && source.path && paths.includes(source.path))
      .map(({ config }) => config),
  );
  process.stdout.write(
    `Removed MCP server ${explicitScope ? name : `"${name}"`} from ${scope} config\n${paths.map((path) => `File modified: ${path}`).join("\n")}\n`,
  );
}

async function health(row: ConfiguredMcpServer): Promise<{ status: string; issue?: string }> {
  if (row.projectStatus === "pending")
    return { status: "\u23f8 Pending approval (run `otherside` to approve)" };
  if (row.projectStatus === "rejected")
    return { status: "\u2717 Rejected (see disabledMcpjsonServers in settings)" };
  if (!row.permitted) return { status: "\u2717 Blocked by enterprise policy" };
  if (!row.enabled) return { status: "\u2298 Disabled for this project (re-enable via /mcp)" };
  const inspection = await inspectServer(row.name, row.runtimeConfig, {
    toolsTimeoutMs: MCP_HEALTH_TOOLS_TIMEOUT_MS,
  });
  if (inspection.status === "needs-auth") return { status: "! Needs authentication" };
  const status = inspection.toolsError
    ? "! Connected · tools fetch failed"
    : inspection.status === "connected"
      ? "\u2713 Connected"
      : "\u2717 Failed to connect";
  return {
    status,
    ...(inspection.error ? { issue: inspection.error } : {}),
  };
}

async function showServers(command: TerminalInvocation, cwd: string): Promise<void> {
  const { loadInstalledPluginState } = await import("@/engine/plugins/operations.ts");
  const { gatherPluginMcpServers } = await import("@/engine/plugins/mcp.ts");
  loadInstalledPluginState();
  setPluginMcpServersProvider(gatherPluginMcpServers);
  const rows = await loadMcpServerStates(cwd);
  if (command.action === "list") {
    const visible = rows.filter((row) => row.projectStatus !== "rejected");
    if (visible.length === 0) {
      process.stdout.write("No MCP servers configured. Use `otherside mcp add` to add a server.\n");
      return;
    }
    const lines = await Promise.all(
      visible.map(async (row) => {
        const probe = await health(row);
        const config = maskMcpConfig(row.config);
        const endpoint =
          config.type === "stdio"
            ? `${config.command} ${config.args.join(" ")}`
            : `${config.url} (${config.type.toUpperCase()})`;
        return `${redactMcpText(row.name)}: ${endpoint} - ${probe.status}${probe.issue ? ` — ${probe.issue}` : ""}`;
      }),
    );
    process.stdout.write(`${lines.join("\n")}\n`);
    return;
  }
  const name = command.positionals[0]!;
  const row = rows.find((entry) => entry.name === name);
  if (!row) throw missingServer(name, rows);
  const probe = await health(row);
  const config = maskMcpConfig(row.config);
  const lines = [
    `${redactMcpText(name)}:`,
    `  Scope: ${mcpScopeLabel(row.source.scope)}`,
    `  Status: ${probe.status}`,
    ...(probe.issue ? [`  Issue: ${probe.issue}`] : []),
    `  Type: ${config.type}`,
  ];
  if (config.type === "stdio") {
    lines.push(`  Command: ${config.command}`, `  Args: ${config.args.join(" ")}`);
    if (config.env)
      lines.push(
        "  Environment:",
        ...Object.entries(config.env).map(([key, value]) => `    ${redactMcpText(key)}=${value}`),
      );
  } else {
    lines.push(`  URL: ${config.url}`);
    if (config.headers)
      lines.push(
        "  Headers:",
        ...Object.entries(config.headers).map(
          ([key, value]) => `    ${redactMcpText(key)}: ${value}`,
        ),
      );
    if (config.oauth) {
      const parts: string[] = [];
      if (config.oauth.clientId) {
        parts.push("client_id configured");
        if (loadOAuthRecord(name, oauthEndpoint(row.runtimeConfig)).client?.clientSecret)
          parts.push("client_secret configured");
      }
      if (config.oauth.callbackPort) parts.push(`callback_port ${config.oauth.callbackPort}`);
      if (parts.length) lines.push(`  OAuth: ${parts.join(", ")}`);
    }
  }
  if (config.timeout !== undefined)
    lines.push(
      `  Timeout: ${config.timeout}ms${config.timeout < 1000 ? " (ignored: below 1000ms minimum)" : ""}`,
    );
  if (
    row.source.scope === "project" &&
    row.source.path &&
    row.source.path !== mcpConfigPath(cwd, "project")
  ) {
    lines.push(`  Config location: ${row.source.path} (inherited project config)`);
  }
  if (row.source.scope !== "dynamic")
    lines.push(
      "",
      `To remove this server, run: otherside mcp remove "${name}" -s ${row.source.scope}`,
    );
  process.stdout.write(`${lines.join("\n")}\n`);
}

async function resetChoices(cwd: string): Promise<void> {
  await resetProjectMcpChoices(cwd);
  const rows = (await loadMcpServerStates(cwd)).filter((row) => row.source.scope === "project");
  process.stdout.write(`${projectChoicesResetReport(rows).join("\n")}\n`);
}

export async function runMcpCommand(command: TerminalInvocation): Promise<number> {
  const cwd = process.cwd();
  try {
    switch (command.action) {
      case "add":
      case "add-json":
        await addServer(command, cwd);
        break;
      case "remove":
        await removeServer(command, cwd);
        break;
      case "list":
      case "get":
        await showServers(command, cwd);
        break;
      case "reset-project-choices":
        await resetChoices(cwd);
        break;
      default:
        throw new Error(`Unknown MCP command: ${command.action}`);
    }
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : "MCP operation failed";
    process.stderr.write(
      `${message
        .split("\n")
        .map((line) => redactMcpText(line))
        .join("\n")}\n`,
    );
    return 1;
  } finally {
    await closeAllClients();
  }
}
