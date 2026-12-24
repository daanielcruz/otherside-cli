import { existsSync, rmSync } from "node:fs";
import { delimiter, join, resolve, sep } from "node:path";
import {
  agentLoadFailureText,
  loadAndRegister as loadAgent,
  loadFromMarkdown as loadAgentFromMarkdown,
  loadFromDirectory,
} from "@/engine/agents/loader.ts";
import type { SubagentDef } from "@/engine/agents/registry.ts";
import * as agentRegistry from "@/engine/agents/registry.ts";
import { isSchedulingDisabled } from "@/engine/background/cron/index.ts";
import { loopSkillPrompt } from "@/engine/background/loop/autonomous.ts";
import { getPluginWorkflows } from "@/engine/background/workflows/runtime/plugins/plugin-workflows.ts";
import type { PluginId } from "@/engine/plugins/identity.ts";
import {
  listPluginInstallations,
  type PluginInstallation,
} from "@/engine/plugins/installations.ts";
import {
  type LoadedPlugin,
  loadPluginsFromDirectories,
  type PluginLoadError,
  resolvePluginComponents,
} from "@/engine/plugins/loader.ts";
import { gatherPluginLspServerSpecs } from "@/engine/plugins/lsp.ts";
import { gatherPluginMcpServers } from "@/engine/plugins/mcp.ts";
import { rewriteSavedPluginNames } from "@/engine/plugins/name-migration.ts";
import {
  currentPartNames,
  type PartName,
  type PartNameTable,
  pluginIdForPartName,
  pluginPartName,
  replacePartNames,
  resolvePartNames,
} from "@/engine/plugins/part-names.ts";
import { schedulePluginPayloadSweep } from "@/engine/plugins/prune.ts";
import {
  applyPersistedEnabledState,
  clear as clearPluginRegistry,
  isRuntimeEnabled as isPluginRuntimeEnabled,
  list as listPluginRegistry,
  pluginIdForPlugin,
  register as registerPlugin,
  replaceSnapshot as replacePluginRegistrySnapshot,
  snapshot as snapshotPluginRegistry,
} from "@/engine/plugins/registry.ts";
import { readEnabledPlugins } from "@/engine/plugins/settings.ts";
import type { LoadedPluginState } from "@/engine/plugins/state.ts";
import {
  clearErrors,
  getSnapshot,
  recordError,
  replaceDesiredState,
  replaceDiskState,
  replaceLoadedState,
  replaceSnapshot,
} from "@/engine/plugins/state.ts";
import { registerPluginUseListener } from "@/engine/plugins/usage.ts";
import {
  loadProjectCommandsFromDirectory,
  loadSkillFromMarkdown,
  readSkillsFromDir,
} from "@/engine/skills/loader.ts";
import type { Skill } from "@/engine/skills/registry.ts";
import * as skillRegistry from "@/engine/skills/registry.ts";
import { pruneAnnouncedMcpTools } from "@/engine/tools/deferred.ts";
import { workflowAuthoringPrompt } from "@/engine/tools/dynamic/Workflow.ts";
import { list as listToolHandlers } from "@/engine/tools/registry.ts";
import explore from "@/harness/agents/fast-explorer/AGENT.md" with { type: "text" };
import generalPurpose from "@/harness/agents/generalist/AGENT.md" with { type: "text" };
import planAgent from "@/harness/agents/planner/AGENT.md" with { type: "text" };
import verifier from "@/harness/agents/verifier/AGENT.md" with { type: "text" };
import codeReviewSkill from "@/harness/skills/code-review/SKILL.md" with { type: "text" };
import dreamSkill from "@/harness/skills/dream/SKILL.md" with { type: "text" };
import grillMeSkill from "@/harness/skills/grill-me/SKILL.md" with { type: "text" };
import initSkill from "@/harness/skills/init/SKILL.md" with { type: "text" };
import loopSkill from "@/harness/skills/loop/SKILL.md" with { type: "text" };
import prReviewSkill from "@/harness/skills/pr-review/SKILL.md" with { type: "text" };
import prSecurityReviewSkill from "@/harness/skills/pr-security-review/SKILL.md" with {
  type: "text",
};
import quorumSkill from "@/harness/skills/quorum/SKILL.md" with { type: "text" };
import ultraplanSkill from "@/harness/skills/ultraplan/SKILL.md" with { type: "text" };
import workflowAuthoringSkill from "@/harness/skills/workflow-authoring/SKILL.md" with {
  type: "text",
};
import WorkflowSchema from "@/harness/tools/Workflow/tool.json" with { type: "json" };
import type { UserConfig } from "@/kernel/config/config.ts";
import { resolveConfig } from "@/kernel/config/resolver.ts";
import { setPluginMcpServersProvider } from "@/kernel/mcp/config.ts";
import { refreshMcpTools } from "@/kernel/mcp/index.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { getTrackedCwd } from "@/kernel/std/state/cwd-state.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const AGENT_CORPUS: { id: string; src: string }[] = [
  { id: "explore", src: explore },
  { id: "general-purpose", src: generalPurpose },
  { id: "plan", src: planAgent },
  { id: "verifier", src: verifier },
];

interface BundledSkill extends Pick<Skill, "name" | "requiresTool" | "requestsWorkflow" | "tools"> {
  src: string;
  promptFor?: (body: string, args: string, ctx?: RequestContext) => string;
  isAvailable?: () => boolean;
}

const SKILL_CORPUS: BundledSkill[] = [
  { name: "init", src: initSkill },
  { name: "dream", src: dreamSkill },
  { name: "grill-me", src: grillMeSkill },
  {
    name: "loop",
    src: loopSkill,
    promptFor: (body, args) => loopSkillPrompt(body, args, process.cwd()),
    isAvailable: () => !isSchedulingDisabled(),
  },
  { name: "pr-review", src: prReviewSkill },
  { name: "pr-security-review", src: prSecurityReviewSkill },
  { name: "code-review", src: codeReviewSkill, requestsWorkflow: true },
  { name: "ultraplan", src: ultraplanSkill, requestsWorkflow: true },
  { name: "quorum", src: quorumSkill, requestsWorkflow: true },
  {
    name: "workflow-authoring",
    src: workflowAuthoringSkill,
    requiresTool: WorkflowSchema.name,
    promptFor: (body, _args, ctx) =>
      ctx ? workflowAuthoringPrompt(body, ctx) : "Workflow is unavailable in this context.",
  },
];

// Session-only plugin dirs from `--plugin-dir` (set by modes/args.ts).
function cliPluginDirs(): string[] {
  const raw = process.env.OTHERSIDE_FLAG_PLUGIN_DIRS;
  if (!raw) return [];
  return raw.split(delimiter).filter((d) => d.length > 0);
}

export interface CorpusLoadOptions {
  readonly config?: UserConfig;
  readonly cwd?: string;
}

function desiredState(config: UserConfig): { enabled: string[]; disabled: string[] } {
  const enabled: string[] = [];
  const disabled: string[] = [];
  for (const [pluginId, value] of Object.entries(config.enabledPlugins ?? {})) {
    (value ? enabled : disabled).push(pluginId);
  }
  enabled.sort();
  disabled.sort();
  return { enabled, disabled };
}

function componentLoadError(pluginId: string, path: string, error: unknown): PluginLoadError {
  return {
    pluginId,
    path,
    stage: "components",
    code: "PLUGIN_COMPONENT_LOAD_FAILED",
    message: error instanceof Error ? error.message : String(error),
    recoveryHint: "Fix the plugin contribution file, then reload plugins.",
  };
}

type PluginRegistryEntries = ReturnType<typeof listPluginRegistry>;
type AgentSnapshot = ReturnType<typeof agentRegistry.snapshot>;
type SkillSnapshot = ReturnType<typeof skillRegistry.snapshot>;

interface PluginReloadCandidate {
  readonly entries: PluginRegistryEntries;
  readonly names: PartNameTable;
  readonly agentDefs: AgentSnapshot;
  readonly skills: SkillSnapshot;
  readonly loaded: LoadedPluginState;
  readonly agents: number;
  readonly skillsCount: number;
  readonly hooks: number;
  readonly mcpServers: number;
  readonly lspServers: number;
  readonly workflows: number;
}

function isPluginContribution(id: string, names: PartNameTable): boolean {
  return pluginIdForPartName(id, names) !== undefined;
}

interface PluginParts {
  readonly agents: SubagentDef[];
  readonly skills: Skill[];
  readonly errors: PluginLoadError[];
}

/** A part another plugin's name owns stays reachable by its full name, never offered. */
function namedSkill(skill: Skill, part: PartName): Skill {
  if (!part.overriddenBy) return { ...skill, name: part.name };
  return {
    ...skill,
    name: part.name,
    aliases: [],
    modelInvocable: false,
    overriddenBy: part.overriddenBy,
  };
}

function commandText(content: string, description: string | undefined): string {
  if (content.startsWith("---")) return content;
  return `---\ndescription: ${description ?? "Plugin command"}\n---\n${content}`;
}

/** Every agent, skill and command one plugin brings, each under the name the table gives it. */
function loadPluginParts(
  pluginId: PluginId,
  plugin: LoadedPlugin,
  names: PartNameTable,
): PluginParts {
  const parts: PluginParts = { agents: [], skills: [], errors: [] };
  let resolved: ReturnType<typeof resolvePluginComponents>;
  try {
    resolved = resolvePluginComponents(plugin);
  } catch (error) {
    parts.errors.push(componentLoadError(pluginId, plugin.path, error));
    return parts;
  }
  for (const agent of resolved.agents) {
    try {
      const part = pluginPartName(pluginId, agent.id, names);
      const def = loadAgentFromMarkdown(part.name, agent.content, "user", agent.path);
      parts.agents.push(part.overriddenBy ? { ...def, overriddenBy: part.overriddenBy } : def);
    } catch (error) {
      parts.errors.push(componentLoadError(pluginId, agent.path, error));
    }
  }
  for (const skill of resolved.skills) {
    try {
      const part = pluginPartName(pluginId, skill.name, names);
      parts.skills.push(
        namedSkill(loadSkillFromMarkdown(part.name, skill.content, false, "plugin"), part),
      );
    } catch (error) {
      parts.errors.push(componentLoadError(pluginId, skill.path, error));
    }
  }
  for (const command of resolved.commands) {
    try {
      const part = pluginPartName(pluginId, command.name, names);
      const declared = command.metadata;
      const content = commandText(command.content, declared?.description);
      const loaded = loadSkillFromMarkdown(part.name, content, false, "plugin");
      parts.skills.push(
        namedSkill(
          {
            ...loaded,
            ...(declared?.description ? { description: declared.description } : {}),
            ...(declared?.argumentHint ? { argumentHint: declared.argumentHint } : {}),
          },
          part,
        ),
      );
    } catch (error) {
      parts.errors.push(componentLoadError(pluginId, command.path, error));
    }
  }
  return parts;
}

function partNamesFor(
  entries: readonly { pluginId: PluginId; plugin: LoadedPlugin }[],
  installations: readonly PluginInstallation[],
): PartNameTable {
  return resolvePartNames({ entries, installations, sessionPluginDirs: cliPluginDirs() });
}

function candidateRuntimeDisabled(
  entries: PluginRegistryEntries,
  persisted: Record<string, boolean> | undefined,
): Set<string> {
  const disabled = new Set<string>();
  const canonicalKeys = new Set(Object.keys(persisted ?? {}));
  for (const { pluginId } of entries) {
    if (canonicalKeys.has(pluginId) && persisted?.[pluginId] === false) disabled.add(pluginId);
  }
  for (const [target, value] of Object.entries(persisted ?? {})) {
    if (target.includes("@") || value !== false) continue;
    const matches = entries.filter(({ plugin }) => plugin.name === target);
    if (matches.length === 1 && !canonicalKeys.has(matches[0]!.pluginId)) {
      disabled.add(matches[0]!.pluginId);
    }
  }
  return disabled;
}

function pluginAgentAndSkillSnapshots(names: PartNameTable): {
  agents: AgentSnapshot;
  skills: SkillSnapshot;
} {
  return {
    agents: agentRegistry.snapshot().filter((def) => !isPluginContribution(def.id, names)),
    skills: skillRegistry.snapshot().filter((skill) => !isPluginContribution(skill.name, names)),
  };
}

async function reloadCandidate(
  config: UserConfig,
  cwd: string,
  previousNames: PartNameTable,
): Promise<PluginReloadCandidate> {
  const pluginDirs = [join(configRoot(), "plugins", "installed"), ...cliPluginDirs()];
  const pluginResult = loadPluginsFromDirectories(pluginDirs, { cwd });
  const entries = pluginResult.plugins.map((plugin) => ({
    pluginId: pluginIdForPlugin(plugin),
    plugin,
  }));
  const runtimeDisabled = candidateRuntimeDisabled(entries, {
    ...readEnabledPlugins(cwd),
    ...config.enabledPlugins,
  });
  const retained = pluginAgentAndSkillSnapshots(previousNames);
  const agentDefs = [...retained.agents];
  const skills = [...retained.skills];
  const errors = [...pluginResult.errors];
  const enabledEntries = entries.filter(({ pluginId }) => !runtimeDisabled.has(pluginId));
  const names = partNamesFor(enabledEntries, listPluginInstallations());
  let agents = 0;
  let skillsCount = 0;

  for (const { pluginId, plugin } of enabledEntries) {
    const parts = loadPluginParts(pluginId, plugin, names);
    agentDefs.push(...parts.agents);
    skills.push(...parts.skills);
    errors.push(...parts.errors);
    agents += parts.agents.length;
    skillsCount += parts.skills.length;
  }

  const enabled = enabledEntries.map(({ plugin }) => plugin);
  const disabled = entries
    .filter(({ pluginId }) => runtimeDisabled.has(pluginId))
    .map(({ plugin }) => plugin);
  let hooks = 0;
  for (const { plugin } of enabledEntries) {
    for (const hookEntries of Object.values(plugin.hooksConfig ?? {})) {
      hooks += hookEntries?.length ?? 0;
    }
  }
  const mcpServers = Object.keys(gatherPluginMcpServers({ entries: enabledEntries, names })).length;
  const lspServers = gatherPluginLspServerSpecs({ entries: enabledEntries }).length;
  const workflows = (await getPluginWorkflows({ entries: enabledEntries, names })).length;
  return {
    entries,
    names,
    agentDefs,
    skills,
    loaded: {
      enabled,
      disabled,
      errors,
      warnings: getSnapshot().warnings,
    },
    agents,
    skillsCount,
    hooks,
    mcpServers,
    lspServers,
    workflows,
  };
}

interface PluginRuntimeSnapshot {
  readonly plugins: ReturnType<typeof snapshotPluginRegistry>;
  readonly names: PartNameTable;
  readonly agents: AgentSnapshot;
  readonly skills: SkillSnapshot;
}

function snapshotPluginRuntime(): PluginRuntimeSnapshot {
  return {
    plugins: snapshotPluginRegistry(),
    names: currentPartNames(),
    agents: agentRegistry.snapshot(),
    skills: skillRegistry.snapshot(),
  };
}

function restorePluginRuntime(before: PluginRuntimeSnapshot): void {
  replacePluginRegistrySnapshot(before.plugins);
  replacePartNames(before.names);
  agentRegistry.replaceSnapshot(before.agents);
  skillRegistry.replaceSnapshot(before.skills);
}

function removeStaleManagedPayloads(
  previous: ReturnType<typeof snapshotPluginRegistry>,
  next: PluginRegistryEntries,
): void {
  const managedRoot = resolve(configRoot(), "plugins", "installed");
  const nextPaths = new Set(next.map(({ plugin }) => resolve(plugin.path)));
  const persistedPaths = new Set(
    listPluginInstallations().map((installation) => resolve(installation.installPath)),
  );
  for (const { plugin } of previous.entries) {
    const path = resolve(plugin.path);
    if (!path.startsWith(`${managedRoot}${sep}`) || nextPaths.has(path) || persistedPaths.has(path))
      continue;
    if (existsSync(path)) rmSync(path, { recursive: true, force: true });
  }
}

export interface PluginReloadOptions {
  readonly refreshMcpTools?: (cwd: string) => Promise<void>;
}

export interface PluginReloadResult {
  readonly ok: boolean;
  readonly agents?: number;
  readonly skills?: number;
  readonly plugins?: number;
  readonly hooks?: number;
  readonly mcpServers?: number;
  readonly lspServers?: number;
  readonly workflows?: number;
  readonly error?: string;
}

export async function reloadPlugins(options?: PluginReloadOptions): Promise<PluginReloadResult> {
  const refresh = options?.refreshMcpTools ?? refreshMcpTools;
  const beforeState = getSnapshot();
  const before = snapshotPluginRuntime();
  const cwd = getTrackedCwd();
  let activeMutationStarted = false;

  const fail = (error: unknown): PluginReloadResult => {
    restorePluginRuntime(before);
    replaceSnapshot({ ...beforeState, needsRefresh: true });
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  };

  try {
    const config = resolveConfig(cwd);
    const candidate = await reloadCandidate(config, cwd, before.names);
    replaceDesiredState(desiredState(config));
    replaceDiskState({ installations: listPluginInstallations() });

    activeMutationStarted = true;
    replacePluginRegistrySnapshot({
      entries: candidate.entries,
      desiredDisabled: candidate.entries
        .filter(({ plugin }) => candidate.loaded.disabled.includes(plugin))
        .map(({ pluginId }) => pluginId),
      runtimeDisabled: candidate.entries
        .filter(({ plugin }) => candidate.loaded.disabled.includes(plugin))
        .map(({ pluginId }) => pluginId),
    });
    replacePartNames(candidate.names);
    agentRegistry.replaceSnapshot(candidate.agentDefs);
    skillRegistry.replaceSnapshot(candidate.skills);
    setPluginMcpServersProvider(gatherPluginMcpServers);
    registerPluginUseListener();
    await refresh(cwd);
    pruneAnnouncedMcpTools(new Set(listToolHandlers().map((handler) => handler.schema.name)));
    replaceLoadedState(candidate.loaded);
    removeStaleManagedPayloads(before.plugins, candidate.entries);
    return {
      ok: true,
      agents: candidate.agents,
      skills: candidate.skillsCount,
      plugins: candidate.entries.length,
      hooks: candidate.hooks,
      mcpServers: candidate.mcpServers,
      lspServers: candidate.lspServers,
      workflows: candidate.workflows,
    };
  } catch (error) {
    if (activeMutationStarted) {
      restorePluginRuntime(before);
      try {
        await refresh(cwd);
      } catch {}
    }
    return fail(error);
  }
}

/**
 * Loads skills, agents, and plugins afresh for a directory and swaps the plugin
 * runtime (plugin MCP servers included) to match. A failed swap reports itself and
 * leaves the freshly loaded corpus in place.
 */
export async function reloadCorpus(
  config: UserConfig,
  cwd: string,
): Promise<ReturnType<typeof loadCorpus> & { pluginReload: PluginReloadResult }> {
  skillRegistry.clear();
  agentRegistry.clear();
  clearPluginRegistry();
  const loaded = loadCorpus({ config, cwd });
  const pluginReload = await reloadPlugins();
  return { ...loaded, pluginReload };
}

/** Registers the skills that ship with the cli and returns how many it registered. */
export function registerBundledSkills(): number {
  let skills = 0;
  for (const { name, src, promptFor, isAvailable, ...options } of SKILL_CORPUS) {
    if (isAvailable !== undefined && !isAvailable()) continue;
    try {
      const skill = { ...loadSkillFromMarkdown(name, src, true), ...options };
      skillRegistry.register(
        promptFor === undefined
          ? skill
          : { ...skill, promptFor: (args, ctx) => promptFor(skill.body, args, ctx) },
      );
      skills += 1;
    } catch {}
  }
  return skills;
}

function recordedInstallations(): PluginInstallation[] {
  try {
    return listPluginInstallations();
  } catch (error) {
    recordError({
      path: join(configRoot(), "plugins", "installed_plugins.json"),
      stage: "discovery",
      code: "PLUGIN_REGISTRY_INVALID",
      message: error instanceof Error ? error.message : String(error),
      recoveryHint: "Repair or remove the installed plugin registry, then reload plugins.",
    });
    return [];
  }
}

export function loadCorpus(options?: CorpusLoadOptions): {
  agents: number;
  skills: number;
  plugins: number;
  agentFailures: string[];
} {
  const cwd = options?.cwd ?? process.cwd();
  const config = options?.config ?? resolveConfig(cwd);
  replaceDesiredState(desiredState(config));
  clearErrors();

  let agents = 0;
  for (const { id, src } of AGENT_CORPUS) {
    try {
      loadAgent(id, src, "builtin");
      agents += 1;
    } catch {}
  }
  const userAgents = loadFromDirectory(join(configRoot(), "agents"), "user");
  const projectAgents = loadFromDirectory(join(cwd, ".otherside", "agents"), "project");
  agents += userAgents.defs.length + projectAgents.defs.length;
  const agentFailures = [...userAgents.failures, ...projectAgents.failures].map(
    agentLoadFailureText,
  );
  let skills = registerBundledSkills();
  skills += readSkillsFromDir(
    join(configRoot(), "skills"),
    "user",
    (directory) => !existsSync(join(directory, ".claude-plugin", "plugin.json")),
  );
  skills += readSkillsFromDir(join(cwd, ".otherside", "skills"), "project");
  skills += loadProjectCommandsFromDirectory(join(cwd, ".otherside", "commands"));

  const pluginDirs = [join(configRoot(), "plugins", "installed"), ...cliPluginDirs()];
  const pluginResult = loadPluginsFromDirectories(pluginDirs, { cwd });
  for (const error of pluginResult.errors) recordError(error);
  for (const plugin of pluginResult.plugins) registerPlugin(plugin);
  applyPersistedEnabledState({ ...readEnabledPlugins(cwd), ...config.enabledPlugins });
  const installations = recordedInstallations();
  replaceDiskState({ installations });

  const enabledEntries = listPluginRegistry().filter((entry) =>
    isPluginRuntimeEnabled(entry.pluginId),
  );
  const names = partNamesFor(enabledEntries, installations);
  replacePartNames(names);
  rewriteSavedPluginNames(
    {
      cwd,
      entries: listPluginRegistry(),
      enabled: new Set(enabledEntries.map(({ pluginId }) => pluginId)),
      installations,
      sessionPluginDirs: cliPluginDirs(),
    },
    recordError,
  );
  for (const { pluginId, plugin } of enabledEntries) {
    const parts = loadPluginParts(pluginId, plugin, names);
    for (const def of parts.agents) agentRegistry.register(def);
    for (const skill of parts.skills) skillRegistry.register(skill);
    for (const error of parts.errors) recordError(error);
    agents += parts.agents.length;
    skills += parts.skills.length;
  }
  const plugins = pluginResult.plugins.length;

  replaceLoadedState({
    enabled: listPluginRegistry()
      .filter((entry) => isPluginRuntimeEnabled(entry.pluginId))
      .map((entry) => entry.plugin),
    disabled: listPluginRegistry()
      .filter((entry) => !isPluginRuntimeEnabled(entry.pluginId))
      .map((entry) => entry.plugin),
    errors: getSnapshot().errors,
    warnings: getSnapshot().warnings,
  });
  setPluginMcpServersProvider(gatherPluginMcpServers);
  registerPluginUseListener();
  // Deferred plugin-payload cleanup: uninstall only stamps payload dirs with
  // an orphan marker; this startup sweep deletes dirs whose marker outlived
  // the retention window (and un-stamps anything that was reinstalled).
  schedulePluginPayloadSweep(cwd);

  return { agents, skills, plugins, agentFailures };
}
