import type { Agent } from "@/engine/queue/index.ts";
import { applySettingPatch, SESSION_SETTINGS } from "@/engine/settings/index.ts";
import { descriptorFor } from "@/kernel/config/registry.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { onSettingsChanged } from "@/kernel/config/settings-watch.ts";

interface ConfigurableAgent {
  readonly deps: Pick<Agent["deps"], "config"> & {
    session: Pick<Agent["deps"]["session"], "cwd">;
  };
  updateConfig: Agent["updateConfig"];
}

/** What a session also takes from an edit made outside it. */
const SETTINGS_FOLLOWED_ON_DISK = ["language", "enableWorkflows"] as const;

export function startAgentConfigSubscriber(agent: ConfigurableAgent): () => void {
  return onSettingsChanged((change) => {
    // A save must not import an unrelated, refused edit or replace session overrides.
    const candidates =
      change.key === undefined
        ? SETTINGS_FOLLOWED_ON_DISK
        : SESSION_SETTINGS.filter((key) => key === change.key);
    const keys = candidates.filter((key) => descriptorFor(key)?.scopes.includes(change.scope));
    if (keys.length === 0) return;
    const resolved = resolveConfig(agent.deps.session.cwd);
    const current = agent.deps.config;
    const changed = keys.filter((key) => resolved[key] !== current[key]);
    if (changed.length === 0) return;

    const next = { ...current };
    applySettingPatch(next, Object.fromEntries(changed.map((key) => [key, resolved[key]])));
    agent.updateConfig(next);
  });
}
