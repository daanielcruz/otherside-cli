import { isSchedulingDisabled } from "@/engine/background/cron/index.ts";
import { computerUseEnabled } from "@/engine/computer-use/session.ts";
import { hasEnabledPluginLspServers } from "@/engine/plugins/lsp.ts";
import { resolveAudioAnalysis } from "@/engine/providers/audio-analysis.ts";
import type { ToolSchema } from "@/engine/tools/contract.ts";
import AnalyzeAudioSchema from "@/harness/tools/AnalyzeAudio/tool.json" with { type: "json" };
import ComputerUseSchema from "@/harness/tools/ComputerUse/tool.json" with { type: "json" };
import CronDeleteSchema from "@/harness/tools/CronDelete/tool.json" with { type: "json" };
import CronListSchema from "@/harness/tools/CronList/tool.json" with { type: "json" };
import EndConversationSchema from "@/harness/tools/EndConversation/tool.json" with { type: "json" };
import EnterWorktreeSchema from "@/harness/tools/EnterWorktree/tool.json" with { type: "json" };
import ExitWorktreeSchema from "@/harness/tools/ExitWorktree/tool.json" with { type: "json" };
import GenerateImageSchema from "@/harness/tools/GenerateImage/tool.json" with { type: "json" };
import GetGoalSchema from "@/harness/tools/GetGoal/tool.json" with { type: "json" };
import ListAgentsSchema from "@/harness/tools/ListAgents/tool.json" with { type: "json" };
import ListMcpResourcesSchema from "@/harness/tools/ListMcpResources/tool.json" with {
  type: "json",
};
import LSPSchema from "@/harness/tools/LSP/tool.json" with { type: "json" };
import NotebookEditSchema from "@/harness/tools/NotebookEdit/tool.json" with { type: "json" };
import PauseGoalSchema from "@/harness/tools/PauseGoal/tool.json" with { type: "json" };
import ReadMcpResourceSchema from "@/harness/tools/ReadMcpResource/tool.json" with { type: "json" };
import ReadMcpResourceDirSchema from "@/harness/tools/ReadMcpResourceDirTool/tool.json" with {
  type: "json",
};
import ScheduleWakeupSchema from "@/harness/tools/ScheduleWakeup/tool.json" with { type: "json" };
import SendMessageSchema from "@/harness/tools/SendMessage/tool.json" with { type: "json" };
import StructuredOutputSchema from "@/harness/tools/StructuredOutput/tool.json" with {
  type: "json",
};
import TaskStopSchema from "@/harness/tools/TaskStop/tool.json" with { type: "json" };
import ToolSearchSchema from "@/harness/tools/ToolSearch/tool.json" with { type: "json" };
import WaitForMcpServersSchema from "@/harness/tools/WaitForMcpServers/tool.json" with {
  type: "json",
};
import WorkflowSchema from "@/harness/tools/Workflow/tool.json" with { type: "json" };
import { endConversationEnabled } from "@/kernel/config/end-conversation.ts";
import { goalToolsEnabled } from "@/kernel/config/goal-tools.ts";
import { hasConnectedResourcesCapableMcpServer, hasPendingMcpServers } from "@/kernel/mcp/index.ts";
import type { ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { Edit as EditTool } from "./builtins/edit/edit.ts";
import { Read as ReadTool } from "./builtins/read/read.ts";
import { ReportFindings } from "./builtins/report-findings.ts";
import { AgentSchema } from "./dynamic/Agent.ts";
import { AskUserQuestionSchema } from "./dynamic/AskUserQuestion.ts";
import { BashSchema } from "./dynamic/Bash.ts";
import { CronCreateSchema } from "./dynamic/CronCreate.ts";
import { MonitorSchema } from "./dynamic/Monitor.ts";
import { SkillSchema } from "./dynamic/Skill.ts";
import { WebFetchSchema } from "./dynamic/WebFetch.ts";
import { WebSearchSchema } from "./dynamic/WebSearch.ts";
import { WriteSchema } from "./dynamic/Write.ts";

export {
  extractBaseCommand,
  splitCommandOnOperators,
  splitCommandParts,
} from "@/engine/tools/_infra/command-analysis/commands.ts";
export {
  destructiveCommandWarning,
  detectDestructiveCommand,
} from "@/engine/tools/_infra/command-analysis/destructive.ts";
export { isReadOnlyBashCommand } from "@/engine/tools/_infra/command-analysis/read-only.ts";
export { parseSedEditInvocation } from "@/engine/tools/_infra/command-analysis/sed-edit.ts";
export { type ValidationIssue, validateToolInput } from "@/engine/tools/_infra/validate.ts";

type ToolCatalogKind = "base" | "deferred" | "skill";

// Scheduled prompts can be switched off; then nothing could ever fire what these tools set up.
function schedulingEnabled(): boolean {
  return !isSchedulingDisabled();
}

interface ToolCatalogEntry {
  schema: ToolSchema;
  kind: ToolCatalogKind;
  isAvailable?: (route?: ProviderModelRoute) => boolean;
}

// Single ordered source of truth for the bundled tool surface. Order is
// wire-significant (tools[] order keys the prompt cache) and pinned by
// catalog-golden.test.ts. `base` tools are always declared; `deferred` tools
// load on demand via ToolSearch; `skill` tools are declared only while a skill
// that brings them is active in the conversation. The standard catalog
// name/schema lists below derive from this; request-injected handler schemas
// may additionally live in allSchemas.
const TOOL_CATALOG = [
  { schema: AgentSchema, kind: "base" },
  { schema: AskUserQuestionSchema, kind: "base" },
  { schema: BashSchema, kind: "base" },
  { schema: EditTool.schema, kind: "base" },
  { schema: ListAgentsSchema, kind: "base" },
  { schema: ReadTool.schema, kind: "base" },
  { schema: ReportFindings.schema, kind: "base" },
  { schema: ScheduleWakeupSchema, kind: "base", isAvailable: schedulingEnabled },
  { schema: SkillSchema, kind: "base" },
  { schema: ToolSearchSchema, kind: "base" },
  { schema: WorkflowSchema, kind: "base" },
  { schema: WriteSchema, kind: "base" },

  {
    schema: AnalyzeAudioSchema,
    kind: "deferred",
    isAvailable: (route) => !!resolveAudioAnalysis(route),
  },
  { schema: ComputerUseSchema, kind: "deferred", isAvailable: computerUseEnabled },
  { schema: CronCreateSchema, kind: "deferred", isAvailable: schedulingEnabled },
  { schema: CronDeleteSchema, kind: "deferred", isAvailable: schedulingEnabled },
  { schema: CronListSchema, kind: "deferred", isAvailable: schedulingEnabled },
  {
    schema: EndConversationSchema,
    kind: "deferred",
    isAvailable: (route) => route !== undefined && endConversationEnabled(route.model),
  },
  { schema: EnterWorktreeSchema, kind: "deferred" },
  { schema: ExitWorktreeSchema, kind: "deferred" },
  { schema: GenerateImageSchema, kind: "deferred" },
  { schema: GetGoalSchema, kind: "deferred", isAvailable: goalToolsEnabled },
  {
    schema: LSPSchema,
    kind: "deferred",
    isAvailable: hasEnabledPluginLspServers,
  },
  {
    schema: ListMcpResourcesSchema,
    kind: "deferred",
    isAvailable: hasConnectedResourcesCapableMcpServer,
  },
  { schema: MonitorSchema, kind: "deferred" },
  { schema: NotebookEditSchema, kind: "deferred" },
  { schema: PauseGoalSchema, kind: "deferred", isAvailable: goalToolsEnabled },
  {
    schema: ReadMcpResourceDirSchema,
    kind: "deferred",
    isAvailable: hasConnectedResourcesCapableMcpServer,
  },
  {
    schema: ReadMcpResourceSchema,
    kind: "deferred",
    isAvailable: hasConnectedResourcesCapableMcpServer,
  },
  { schema: SendMessageSchema, kind: "deferred" },
  { schema: TaskStopSchema, kind: "deferred" },
  { schema: WebFetchSchema, kind: "deferred" },
  { schema: WebSearchSchema, kind: "deferred" },
  {
    schema: WaitForMcpServersSchema,
    kind: "deferred",
    isAvailable: hasPendingMcpServers,
  },
] satisfies ToolCatalogEntry[];

function schemasForKind(
  kind: ToolCatalogKind,
  options?: { includeUnavailable?: boolean; route?: ProviderModelRoute | undefined },
): ToolSchema[] {
  const includeUnavailable = options?.includeUnavailable ?? false;
  return TOOL_CATALOG.filter(
    (entry) =>
      entry.kind === kind &&
      (includeUnavailable || entry.isAvailable === undefined || entry.isAvailable(options?.route)),
  ).map((entry) => entry.schema);
}

export const baseSchemas = schemasForKind("base");
export const BASE_TOOL_NAMES: readonly string[] = baseSchemas.map((schema) => schema.name);

export function deferredSchemas(route?: ProviderModelRoute): ToolSchema[] {
  return schemasForKind("deferred", { route });
}

export function deferredToolNames(route?: ProviderModelRoute): string[] {
  return deferredSchemas(route).map((schema) => schema.name);
}

export function isBundledDeferredToolName(name: string): boolean {
  return TOOL_CATALOG.some((entry) => entry.kind === "deferred" && entry.schema.name === name);
}

export function toolAvailableForRoute(name: string, route?: ProviderModelRoute): boolean {
  const entry = TOOL_CATALOG.find((candidate) => candidate.schema.name === name);
  return !entry?.isAvailable || entry.isAvailable(route);
}

/** The catalog's skill tools named in `names` that the route can use, in catalog order. */
export function skillToolSchemas(
  names: ReadonlySet<string>,
  route?: ProviderModelRoute,
): ToolSchema[] {
  return schemasForKind("skill", { route }).filter((schema) => names.has(schema.name));
}

export const allSchemas = [
  ...schemasForKind("base", { includeUnavailable: true }),
  ...schemasForKind("deferred", { includeUnavailable: true }),
  ...schemasForKind("skill", { includeUnavailable: true }),
  // Handler-only: each active outputSchema injects its request-specific declaration.
  StructuredOutputSchema,
] satisfies ToolSchema[];

const byName = new Map(allSchemas.map((schema) => [schema.name, schema]));

export function schemaFor(name: string): ToolSchema | undefined {
  return byName.get(name);
}

export function requireSchema(name: string): ToolSchema {
  const schema = schemaFor(name);
  if (!schema) throw new Error(`missing bundled tool schema: ${name}`);
  return schema;
}
