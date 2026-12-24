import type { PluginNameOwner } from "@/engine/plugins/part-names.ts";
import { type PromptSegment, splitShellCommands } from "@/kernel/std/proc/shell-prefix.ts";
import { createRegistry } from "@/kernel/std/state/registry.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { substituteArguments, substituteArgumentsAroundCommands } from "./arguments.ts";

/**
 * What the agent of a `context: fork` skill starts from: the skill's
 * instructions alone, or the conversation that ran it with the instructions
 * after it. Frontmatter names it `forkFrom`.
 */
export const SKILL_FORK_STARTS = ["instructions", "conversation"] as const;
export type SkillForkStart = (typeof SKILL_FORK_STARTS)[number];

const SKILL_FORK_START_SET: ReadonlySet<string> = new Set(SKILL_FORK_STARTS);
export function isSkillForkStart(value: unknown): value is SkillForkStart {
  return typeof value === "string" && SKILL_FORK_START_SET.has(value);
}

export interface Skill {
  name: string;
  aliases: string[];
  description: string;
  whenToUse: string;
  argumentHint: string | null;
  userInvocable: boolean;
  modelInvocable: boolean;
  context: "inline" | "fork";
  /** Only for `context: fork`; absent means the agent starts from the instructions alone. */
  forkStart?: SkillForkStart;
  body: string;
  builtin: boolean;
  /** Where the skill came from: user dir, project dir, bundled, or a plugin. */
  source: "user" | "project" | "builtin" | "plugin";
  /** Skill directory (or markdown file) when loaded from disk. */
  skillRoot?: string;
  /** The skill's own frontmatter opts out of model invocation (author lock). */
  authorModelLock: boolean;
  /** Names the `arguments` frontmatter gives to argument positions, for `$name` placeholders. */
  argumentNames?: readonly string[];
  /** Built-in instructions that depend on arguments or the invoking tool's request. */
  promptFor?: (args: string, ctx?: RequestContext) => string;
  /** Only offer and invoke this built-in when its tool is declared on the request. */
  requiresTool?: string;
  /** Typing this bundled command opts its own turn into Workflow. */
  requestsWorkflow?: true;
  /** Catalog skill tools declared to the model while this skill is invoked in the conversation. */
  tools?: readonly string[];
  /** A plugin's part whose short name another plugin holds: reachable by its full name only. */
  overriddenBy?: PluginNameOwner;
}

const registry = createRegistry<Skill>({
  keyOf: (s) => s.name,
  supportsAlias: "inline",
  aliasOf: (s) => s.aliases,
});

export type SkillRegistrySnapshot = readonly Skill[];

export function register(skill: Skill): void {
  registry.register(skill);
}

export function get(name: string): Skill | undefined {
  return registry.get(name);
}

export function list(): Skill[] {
  return registry.list().sort((a, b) => a.name.localeCompare(b.name));
}

export function snapshot(): SkillRegistrySnapshot {
  return registry.list();
}

export function replaceSnapshot(next: SkillRegistrySnapshot): void {
  registry.clear();
  for (const skill of next) registry.register(skill);
}

export function clear(): void {
  registry.clear();
}

/** A skill's words for the arguments it was invoked with. */
export function promptBody(skill: Skill, args: string): string {
  return skill.promptFor
    ? skill.promptFor(args)
    : substituteArguments(skill.body, args, skill.argumentNames);
}

/**
 * A skill's words cut at the shell commands its own text marks, with the
 * arguments filled around and into them. Words built for the arguments carry no
 * commands: only what the skill wrote runs.
 */
export function promptSegments(skill: Skill, args: string, ctx?: RequestContext): PromptSegment[] {
  if (skill.promptFor) return [{ kind: "text", text: skill.promptFor(args, ctx) }];
  return substituteArgumentsAroundCommands(
    splitShellCommands(skill.body),
    args,
    skill.argumentNames,
  );
}

export function lookupInvocableBody(name: string): string | null {
  if (name.length === 0 || name.includes("/") || name.includes("..")) return null;
  const skill = registry.get(name);
  if (!skill || skill.name !== name) return null;
  return skill.body;
}

export function hasRequiredTool(skill: Skill, declaredToolNames?: ReadonlySet<string>): boolean {
  return !skill.requiresTool || !!declaredToolNames?.has(skill.requiresTool);
}

export function availableNames(declaredToolNames?: ReadonlySet<string>): string[] {
  return registry
    .list()
    .filter((skill) => hasRequiredTool(skill, declaredToolNames))
    .map((s) => s.name)
    .sort();
}
