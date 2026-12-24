import { listPluginInstallations } from "@/engine/plugins/installation-registry.ts";
import { loadPluginsFromDirectories } from "@/engine/plugins/loader.ts";
import { listPluginMcpServers, type PluginMcpServer } from "@/engine/plugins/mcp.ts";
import { resolvePartNames } from "@/engine/plugins/part-names.ts";
import { pluginIdForPlugin } from "@/engine/plugins/registry.ts";
import { readEnabledPlugins } from "@/engine/plugins/settings.ts";

/**
 * The servers the enabled plugins installed for `directory` bring, keyed as a session names
 * them, those a same-named plugin holds back included. Read from disk the way the command line
 * does, without touching the plugin registry or the part names the process's sessions use.
 */
export function pluginMcpServers(directory: string): PluginMcpServer[] {
  try {
    const enabled = readEnabledPlugins(directory);
    const entries = loadPluginsFromDirectories([], { cwd: directory })
      .plugins.map((plugin) => ({ pluginId: pluginIdForPlugin(plugin), plugin }))
      .filter(
        ({ pluginId, plugin }) => enabled[pluginId] !== false && enabled[plugin.name] !== false,
      );
    const names = resolvePartNames({
      entries,
      installations: listPluginInstallations(),
      sessionPluginDirs: [],
    });
    return listPluginMcpServers({ entries, names });
  } catch {
    // An unreadable plugin setting costs the plugin rows, never the list.
    return [];
  }
}
