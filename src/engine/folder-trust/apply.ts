import { reloadCorpus } from "@/engine/corpus.ts";
import type { Agent } from "@/engine/queue/index.ts";
import type { UserConfig } from "@/kernel/config/config.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { currentSessionOverride } from "@/kernel/config/session-override.ts";

/**
 * Makes `dir`'s configuration the one in force: its settings resolve again under
 * the launch flags and its skills, agents, plugins and MCP servers load afresh.
 */
export async function applyFolderContent(
  agent: Pick<Agent, "updateConfig">,
  dir: string,
): Promise<UserConfig> {
  const config = resolveConfig(dir, currentSessionOverride());
  agent.updateConfig(config);
  await reloadCorpus(config, dir);
  return config;
}
