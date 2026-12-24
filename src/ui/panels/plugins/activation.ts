import { reloadCorpus } from "@/engine/corpus.ts";
import { getSnapshot } from "@/engine/plugins/state.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { onSubmitRef, runningRef } from "@/store/turn-run/index.ts";
import { publishPanelTranscriptLine } from "@/ui/panels/transcript-feedback.ts";

/** What an in-panel change says about when it takes effect. */
export const APPLIES_ON_CLOSE = "Applies when you close this menu.";
/** The installed list's note while changes wait for the panel to close. */
export const CHANGES_APPLY_ON_CLOSE = "Changes apply when you close this menu";
const RELOAD_QUEUED =
  "Plugin changes apply when the current response finishes (/reload is queued).";

/** How a fresh install came to be in use, or why it waits. */
export type Activation = "activated" | "reload-required";

/**
 * Puts what was just installed to use now: skills, agents, commands, hooks and
 * plugin MCP servers load as `/reload` loads them. A turn in flight keeps the
 * runtime it started with, so the change waits for the panel to close instead.
 */
export async function activateInstalledPlugins(): Promise<Activation> {
  if (runningRef.current) return "reload-required";
  const cwd = process.cwd();
  const { pluginReload } = await reloadCorpus(resolveConfig(cwd), cwd);
  return pluginReload.ok ? "activated" : "reload-required";
}

/** The suffix an install line carries for how its plugin came to be in use. */
export function activationSuffix(activation: Activation): string {
  return activation === "activated" ? "Plugin is now active." : "Run /reload to apply.";
}

/**
 * Changes the panel staged take effect as it closes: `/reload` runs as if typed,
 * or waits in the queue behind a turn in flight, which the transcript says.
 */
export function reloadStagedChanges(): void {
  if (!getSnapshot().needsRefresh) return;
  const submit = onSubmitRef.current;
  if (!submit) return;
  if (runningRef.current) publishPanelTranscriptLine("/plugins", RELOAD_QUEUED);
  queueMicrotask(() => void submit("/reload"));
}
