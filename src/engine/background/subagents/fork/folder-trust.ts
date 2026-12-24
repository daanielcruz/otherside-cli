import { dirname, resolve } from "node:path";
import type { SubagentDef } from "@/engine/agents/registry.ts";
import { isFolderContentHeld } from "@/kernel/config/project-trust.ts";

/** The folder whose `.otherside/agents` holds a project agent file. */
function owningFolder(sourcePath: string): string {
  return resolve(dirname(sourcePath), "..", "..");
}

/**
 * The definition an agent runs from. An agent file in a folder not yet trusted
 * keeps its tools, model, skills and prompt; the permission mode, hooks and
 * servers it names wait until the folder is trusted.
 */
export function definitionForRun(def: SubagentDef): SubagentDef {
  if (def.scope !== "project" || def.sourcePath === undefined) return def;
  if (!isFolderContentHeld(owningFolder(def.sourcePath))) return def;
  const { permissionMode: _mode, hooks: _hooks, mcpServers: _servers, ...kept } = def;
  return kept;
}
