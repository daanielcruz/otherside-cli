import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parseWorkflowScript } from "@/engine/background/workflows/runtime/parser/meta.ts";
import { WORKFLOW_SCRIPT_MAX_BYTES } from "@/engine/background/workflows/runtime/parser/types.ts";
import type { WorkflowDefinition } from "@/engine/background/workflows/runtime/registry/types.ts";
import type { LoadedPlugin } from "@/engine/plugins/loader.ts";
import { type PartNameTable, pluginPartName } from "@/engine/plugins/part-names.ts";
import type { PluginRegistryEntry } from "@/engine/plugins/registry.ts";
import * as pluginsRegistry from "@/engine/plugins/registry.ts";

const SCRIPT_EXTENSION = ".js";

interface PluginWorkflowSource {
  readonly pluginId: string;
  readonly plugin: LoadedPlugin;
  readonly names: PartNameTable | undefined;
}

export async function getPluginWorkflows(options?: {
  entries?: readonly PluginRegistryEntry[];
  names?: PartNameTable;
}): Promise<WorkflowDefinition[]> {
  const seenPaths = new Set<string>();
  const collected: WorkflowDefinition[] = [];
  const entries = options?.entries ?? pluginsRegistry.list();

  for (const { pluginId, plugin } of entries) {
    if (!options?.entries && !pluginsRegistry.isRuntimeEnabled(pluginId)) continue;
    const source = { pluginId, plugin, names: options?.names };
    collected.push(...(await loadPluginWorkflowsFromDirectory(source, seenPaths)));
  }

  return collected;
}

async function loadPluginWorkflowsFromDirectory(
  source: PluginWorkflowSource,
  seenPaths: Set<string>,
): Promise<WorkflowDefinition[]> {
  const { plugin } = source;
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(plugin.workflowsPath!, { withFileTypes: true });
  } catch {
    return [];
  }

  const loaded = await Promise.all(
    entries.map((entry) => loadPluginWorkflowEntry(source, entry, seenPaths)),
  );
  return loaded.filter((workflow): workflow is WorkflowDefinition => workflow !== null);
}

async function loadPluginWorkflowEntry(
  { pluginId, plugin, names }: PluginWorkflowSource,
  entry: import("node:fs").Dirent,
  seenPaths: Set<string>,
): Promise<WorkflowDefinition | null> {
  if (!entry.isFile() && !entry.isSymbolicLink()) return null;
  if (!entry.name.endsWith(SCRIPT_EXTENSION)) return null;

  const filePath = join(plugin.workflowsPath!, entry.name);
  let resolvedPath: string;
  try {
    resolvedPath = await realpath(filePath);
  } catch {
    return null;
  }
  if (seenPaths.has(resolvedPath)) return null;
  seenPaths.add(resolvedPath);

  let script: string;
  try {
    script = await readFile(filePath, "utf8");
  } catch {
    return null;
  }
  if (Buffer.byteLength(script, "utf8") > WORKFLOW_SCRIPT_MAX_BYTES) return null;

  try {
    const parsed = parseWorkflowScript(script);
    const part = pluginPartName(pluginId, parsed.meta.name, names);
    return {
      source: "plugin",
      plugin,
      pluginManifest: plugin.manifest,
      name: part.name,
      // A workflow whose short name another plugin holds runs by its full name only.
      ...(part.overriddenBy ? { hidden: true } : {}),
      description: parsed.meta.description,
      script,
      filePath,
      ...(parsed.meta.whenToUse !== undefined ? { whenToUse: parsed.meta.whenToUse } : {}),
      ...(parsed.meta.phases !== undefined ? { phases: parsed.meta.phases } : {}),
    };
  } catch {
    return null;
  }
}
