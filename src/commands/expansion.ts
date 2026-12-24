import { parseFrontmatter } from "@/engine/agents/frontmatter.ts";
import { resolvePluginComponents } from "@/engine/plugins/loader.ts";
import { pluginPartName, registeredPartName } from "@/engine/plugins/part-names.ts";
import * as pluginsRegistry from "@/engine/plugins/registry.ts";
import { parseArgumentNames, substituteArguments } from "@/engine/skills/arguments.ts";
import * as skillsRegistry from "@/engine/skills/registry.ts";

/** Where a command's words came from, for the hook that watches expansions. */
export type ExpansionSource = "user" | "project" | "builtin" | "plugin";

export interface CommandExpansion {
  /** The command's words with the arguments already in place. */
  readonly prompt: string;
  readonly source: ExpansionSource;
}

function pluginCommandPrompt(name: string, args: string): string | null {
  for (const { pluginId, plugin } of pluginsRegistry.list()) {
    if (!pluginsRegistry.isRuntimeEnabled(pluginId)) continue;
    for (const command of resolvePluginComponents(plugin).commands) {
      if (pluginPartName(pluginId, command.name).name.toLowerCase() !== name.toLowerCase()) {
        continue;
      }
      // A command file carries the same frontmatter a skill does; the reader's
      // turn is the prose under it, never the metadata block.
      const { body, argumentNames } = commandFileText(command.content);
      return substituteArguments(body, args, argumentNames);
    }
  }
  return null;
}

function commandFileText(content: string): { body: string; argumentNames: string[] } {
  try {
    const { fields, body } = parseFrontmatter(content);
    return { body, argumentNames: parseArgumentNames(fields.arguments) };
  } catch {
    return { body: content, argumentNames: [] };
  }
}

/**
 * The words a command sends as the turn, or null when nothing answers to the
 * name. A skill and a plugin command are both prompt expansions, so they
 * resolve here together rather than each growing its own path.
 */
export function expandCommand(typed: string, args: string): CommandExpansion | null {
  const name = registeredPartName(typed);
  const skill = skillsRegistry.get(name);
  if (skill) {
    return { prompt: skillsRegistry.promptBody(skill, args), source: skill.source };
  }
  const prompt = pluginCommandPrompt(name, args);
  if (prompt === null) return null;
  return { prompt, source: "plugin" };
}
