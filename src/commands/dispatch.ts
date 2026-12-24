import { existsSync } from "node:fs";
import { CATALOG, type SlashCommand } from "@/commands/catalog.ts";
import { expandCommand } from "@/commands/expansion.ts";
import { handleServerPrompt } from "@/commands/handlers/mcp-prompt.ts";
import { DEFAULT_BY_KIND, HANDLERS } from "@/commands/handlers.ts";
import { commandHint } from "@/commands/hints.ts";
import type { SlashContext, SlashResult } from "@/commands/types.ts";
import { findServerPrompt, listServerPrompts, promptCommandName } from "@/engine/mcp/prompts.ts";
import { resolvePluginComponents } from "@/engine/plugins/loader.ts";
import { pluginPartName, registeredPartName } from "@/engine/plugins/part-names.ts";
import * as pluginsRegistry from "@/engine/plugins/registry.ts";
import { promptInputModeOf } from "@/engine/queue/turn/bash-input.ts";
import * as skillsRegistry from "@/engine/skills/registry.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { fireConfiguredHooks } from "@/kernel/hooks/handler.ts";

export type { PendingChange, SlashContext, SlashResult } from "@/commands/types.ts";
export { isAbortMessage } from "@/commands/types.ts";

export function looksLikeCommand(token: string): boolean {
  if (token === "") return false;
  return !/[^a-zA-Z0-9@:\-_]/.test(token);
}

function sortedCatalog(): readonly SlashCommand[] {
  return [...CATALOG].sort((a, b) => a.name.localeCompare(b.name));
}

function lookupByName(): ReadonlyMap<string, SlashCommand> {
  const map = new Map<string, SlashCommand>();
  for (const cmd of CATALOG) {
    map.set(cmd.name.toLowerCase(), cmd);
    if (cmd.aliases) {
      for (const alias of cmd.aliases) map.set(alias.toLowerCase(), cmd);
    }
  }
  return map;
}

export function lookup(name: string): SlashCommand | undefined {
  const builtin = lookupByName().get(name.toLowerCase());
  if (builtin) return builtin;

  const skill = skillsRegistry.get(registeredPartName(name.toLowerCase()));
  if (skill) {
    return {
      name: skill.name,
      kind: "skill",
      description: commandHint(skill.name, skill.description || "Dynamic skill"),
      ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
      aliases: skill.aliases,
    };
  }

  const serverPrompt = findServerPrompt(name);
  if (serverPrompt) {
    const fullName = promptCommandName(serverPrompt.server, serverPrompt.name);
    return {
      name: fullName,
      kind: "instant",
      description: commandHint(
        fullName,
        serverPrompt.description || `Prompt from the ${serverPrompt.server} server`,
      ),
      ...(serverPrompt.argumentNames.length > 0
        ? { argumentHint: serverPrompt.argumentNames.map((arg) => `<${arg}>`).join(" ") }
        : {}),
    };
  }

  const typed = registeredPartName(name).toLowerCase();
  for (const { pluginId, plugin } of pluginsRegistry.list()) {
    if (!pluginsRegistry.isRuntimeEnabled(pluginId)) continue;
    const resolved = resolvePluginComponents(plugin);
    for (const cmd of resolved.commands) {
      const commandName = pluginPartName(pluginId, cmd.name).name;
      if (commandName.toLowerCase() === typed) {
        return {
          name: commandName,
          kind: "skill",
          description: commandHint(commandName, cmd.metadata?.description || "Plugin command"),
          ...(cmd.metadata?.argumentHint ? { argumentHint: cmd.metadata.argumentHint } : {}),
        };
      }
    }
  }

  return undefined;
}

/**
 * The command a slash submission runs, or null when the text is a message: not
 * slash-shaped, or an unknown name that is not command-shaped or names an existing
 * path (`/tmp/build.log failed`).
 */
export function slashCommandName(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const name = trimmed.slice(1).trim().split(/\s+/)[0] ?? "";
  if (name === "") return null;
  if (lookup(name)) return name;
  return looksLikeCommand(name) && !existsSync(`/${name}`) ? name : null;
}

/**
 * Whether the client runs this submission itself instead of sending it to the
 * model: a slash command or a `!` shell line. Queued input never batches across one.
 */
export function isLocalCommandInput(text: string): boolean {
  return promptInputModeOf(text) === "bash" || slashCommandName(text) !== null;
}

export function listCompletions(prefix: string): SlashCommand[] {
  if (/\s/.test(prefix)) return [];
  const p = prefix.toLowerCase();

  const all: SlashCommand[] = [...sortedCatalog()];
  // Plugin commands are loaded into the skill registry under their part names: the
  // short name of a plugin that owns its name, the full one of a plugin overridden.
  for (const skill of skillsRegistry.list()) {
    all.push({
      name: skill.name,
      kind: "skill",
      description: commandHint(skill.name, skill.description || "Dynamic skill"),
      ...(skill.argumentHint ? { argumentHint: skill.argumentHint } : {}),
      aliases: skill.aliases,
    });
  }
  for (const prompt of listServerPrompts()) {
    const fullName = promptCommandName(prompt.server, prompt.name);
    all.push({
      name: fullName,
      kind: "instant",
      description: commandHint(
        fullName,
        prompt.description || `Prompt from the ${prompt.server} server`,
      ),
      ...(prompt.argumentNames.length > 0
        ? { argumentHint: prompt.argumentNames.map((arg) => `<${arg}>`).join(" ") }
        : {}),
    });
  }

  const listed = firstOfEachName(all);
  if (p.length === 0) return listed.sort((a, b) => a.name.localeCompare(b.name));
  return listed
    .filter((c) => c.name.toLowerCase().startsWith(p))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function firstOfEachName(commands: readonly SlashCommand[]): SlashCommand[] {
  const seen = new Set<string>();
  return commands.filter((command) => {
    if (seen.has(command.name)) return false;
    seen.add(command.name);
    return true;
  });
}

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const m = a.length;
  const n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  let curr = Array.from({ length: n + 1 }, () => 0);
  for (let i = 1; i <= m; i++) {
    curr[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const val1 = (curr[j - 1] ?? 0) + 1;
      const val2 = (prev[j] ?? 0) + 1;
      const val3 = (prev[j - 1] ?? 0) + cost;
      curr[j] = Math.min(val1, val2, val3);
    }
    [prev, curr] = [curr, prev];
  }
  return prev[n] ?? 0;
}

export function findClosestCommand(name: string): string | null {
  const target = name.toLowerCase();
  let bestCommand: string | null = null;
  let bestDistance = Infinity;

  const allNames = new Set<string>();
  for (const cmd of CATALOG) {
    allNames.add(cmd.name);
    for (const alias of cmd.aliases || []) allNames.add(alias);
  }
  for (const skill of skillsRegistry.list()) {
    allNames.add(skill.name);
    for (const alias of skill.aliases || []) allNames.add(alias);
  }
  for (const { pluginId, plugin } of pluginsRegistry.list()) {
    if (!pluginsRegistry.isRuntimeEnabled(pluginId)) continue;
    const resolved = resolvePluginComponents(plugin);
    for (const cmd of resolved.commands) {
      allNames.add(pluginPartName(pluginId, cmd.name).name);
    }
  }

  for (const checkName of allNames) {
    const dist = editDistance(checkName.toLowerCase(), target);
    if (dist <= 2 && dist < bestDistance) {
      bestDistance = dist;
      bestCommand = checkName;
    }
  }
  return bestCommand;
}

export async function dispatch(input: string, ctx: SlashContext): Promise<SlashResult> {
  if (!input.startsWith("/")) return { kind: "unknown", feedback: "not a slash command" };
  const tail = input.slice(1).trim();
  const [name] = tail.split(/\s+/);
  if (!name) return { kind: "unknown", feedback: "empty command" };
  const cmd = lookup(name);
  if (!cmd) {
    if (slashCommandName(input) === null) return { kind: "unknown", shouldQuery: true };
    let feedback = `Unknown command: /${name}`;
    const suggestion = findClosestCommand(name);
    if (suggestion) {
      feedback += `. Did you mean /${suggestion}?`;
    }
    const args = tail.slice(name.length).trim();
    if (args) {
      feedback += `\nArgs from unknown skill: ${args}`;
    }
    return { kind: "unknown", feedback };
  }
  const args = tail.slice(name.length).trim();
  // A server's prompt is named by its server, so it never collides with a
  // catalog entry and is looked up before the by-kind default.
  const handler =
    HANDLERS[cmd.name] ??
    (findServerPrompt(cmd.name) ? handleServerPrompt : DEFAULT_BY_KIND[cmd.kind]);
  const result = await handler(cmd, args, ctx);
  if (result.kind !== "skill" && result.kind !== "workflow") return result;
  return await announceExpansion(cmd, args, ctx, result);
}

/**
 * A skill, a plugin command and a workflow command are all the same shape: the
 * command stands in for words. Resolving those words here does two things and
 * only two: it refuses a name whose definition is missing, and it announces the
 * expansion to the hooks that watch it — exactly once, on the one path every
 * such command takes. How the words then run (a turn, or a fork) is decided by
 * the command's own frontmatter, which the skill runner reads.
 */
async function announceExpansion(
  cmd: SlashCommand,
  args: string,
  ctx: SlashContext,
  result: SlashResult,
): Promise<SlashResult> {
  const expansion = expandCommand(cmd.name, args);
  if (!expansion) {
    return {
      kind: "unknown",
      command: cmd,
      feedback: `/${cmd.name} could not be resolved — its definition is missing or unreadable.`,
    };
  }
  await fireConfiguredHooks(ctx.config ?? resolveConfig(ctx.session.cwd), "userPromptExpansion", {
    kind: "userPromptExpansion",
    ctx: {
      expansionType: "slash_command",
      commandName: cmd.name,
      commandArgs: args,
      commandSource: expansion.source,
      prompt: expansion.prompt,
      sessionId: ctx.session.id,
      cwd: ctx.session.cwd,
    },
  });
  return result;
}
