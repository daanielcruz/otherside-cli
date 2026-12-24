import { loadCorpus } from "@/engine/corpus.ts";
import * as tools from "@/engine/tools/registry.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { loadEnabledMcpConfig } from "@/kernel/mcp/config.ts";
import type { McpServerConfig } from "@/kernel/mcp/protocol/types.ts";
import { parseWireToolName } from "@/kernel/mcp/protocol/wire-name.ts";
import {
  loadNamespacedMcpRuntime,
  type NamespacedMcpRuntime,
} from "@/kernel/mcp/runtime/manager.ts";
import { isMcpServerPermittedByPolicy } from "@/kernel/mcp/server-policy.ts";
import { invalidParams } from "@/modes/acp/protocol/errors.ts";
import type { SessionSetup } from "@/modes/acp/protocol/schema.ts";

/**
 * Connects the servers a session in `setup.cwd` has: the folder's, its plugins' and the
 * client's. The folder's corpus is loaded first, since its plugins bring servers too.
 */
export async function openSessionMcp(
  id: string,
  setup: SessionSetup,
  config: UserConfig,
): Promise<NamespacedMcpRuntime> {
  loadCorpus({ config, cwd: setup.cwd });
  const configured = await loadEnabledMcpConfig(setup.cwd);
  const servers = new Map<string, McpServerConfig>(Object.entries(configured.mcpServers));
  const names = new Set<string>();
  for (const server of setup.mcpServers) {
    if (names.has(server.name)) invalidParams(`Duplicate MCP server '${server.name}'.`);
    names.add(server.name);
    if ("command" in server)
      servers.set(server.name, {
        type: "stdio",
        command: server.command,
        args: server.args,
        env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
        cwd: setup.cwd,
      });
    else
      servers.set(server.name, {
        type: server.type,
        url: server.url,
        headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
      });
  }
  for (const [name, server] of servers) {
    if (!isMcpServerPermittedByPolicy(setup.cwd, name, server))
      invalidParams(`MCP server '${name}' is blocked by policy.`);
    if (server.type === "stdio") servers.set(name, { ...server, cwd: server.cwd ?? setup.cwd });
  }
  return loadNamespacedMcpRuntime({ namespace: `acp:${id}`, servers: Object.fromEntries(servers) });
}

export function activateSessionMcp(runtime: NamespacedMcpRuntime): () => void {
  const previous = new Map(
    tools
      .list()
      .filter((handler) => parseWireToolName(handler.schema.name) !== null)
      .map((handler) => [
        handler.schema.name,
        { handler, namespace: tools.getNamespace(handler.schema.name) },
      ]),
  );
  for (const name of previous.keys()) tools.unregister(name);
  for (const handler of runtime.handlers) {
    const server = parseWireToolName(handler.schema.name)?.[0] ?? "session";
    tools.registerWithNamespace(`mcp:${server}`, handler);
  }
  return () => {
    for (const handler of runtime.handlers) tools.unregister(handler.schema.name);
    for (const { handler, namespace } of previous.values()) {
      if (namespace) tools.registerWithNamespace(namespace, handler);
      else tools.register(handler);
    }
  };
}
