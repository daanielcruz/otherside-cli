import { isWorkflowEnabled } from "@/engine/background/workflows/runtime/gate.ts";
import { adapterExcludedBaseTools } from "@/engine/contract/prompt-adapter.ts";
import { weighsDelegationCostFirst } from "@/engine/model/facts/prompt-sections.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import {
  isLeanPromptForModel,
  isToldOfSystemTurns,
} from "@/engine/providers/_shared/prompt-tier.ts";
import { isImageGenerationAvailable } from "@/engine/providers/image-generation.ts";
import { invokedSkillTools } from "@/engine/skills/invoked-tools.ts";
import { editToolDescription } from "@/engine/tools/builtins/edit/edit.ts";
import { getReadToolDescription } from "@/engine/tools/builtins/read/read.ts";
import type { ToolSchema } from "@/engine/tools/contract.ts";
import {
  activeDeferredToolNames,
  declaredSchemasForOverrides,
  skillSchemasForOverrides,
} from "@/engine/tools/deferred.ts";
import { buildAgentDescription, buildAgentInputSchema } from "@/engine/tools/dynamic/Agent.ts";
import { getAskUserQuestionToolDescription } from "@/engine/tools/dynamic/AskUserQuestion.ts";
import { buildBashInputSchema, getBashPrompt } from "@/engine/tools/dynamic/Bash.ts";
import { getMonitorDescription } from "@/engine/tools/dynamic/Monitor.ts";
import { getSkillToolDescription } from "@/engine/tools/dynamic/Skill.ts";
import { inSystemTurnWording } from "@/engine/tools/dynamic/system-channel.ts";
import { getWebFetchDescription } from "@/engine/tools/dynamic/WebFetch.ts";
import { buildWorkflowDescription } from "@/engine/tools/dynamic/Workflow.ts";
import { writeToolDescription } from "@/engine/tools/dynamic/Write.ts";
import * as toolsRegistry from "@/engine/tools/registry.ts";
import type { ProviderToolDeclaration, TurnProvider } from "@/engine/translator/types.ts";
import { DEFAULT_CONFIG, type UserConfig } from "@/kernel/config/config.ts";
import { isMcpToolName } from "@/kernel/mcp/index.ts";
import { hasWholeToolDenyRule } from "@/kernel/permissions/index.ts";
import type { PermissionRule } from "@/kernel/permissions/types.ts";
import type { Message } from "@/kernel/std/types/message.ts";

export interface ProviderToolDescriptionOptions {
  providerId: TurnProvider["id"];
  model?: string;
  mainAgent?: boolean;
  workflowSizeGuideline?: UserConfig["workflowSizeGuideline"];
}

export function providerToolDescription(
  schema: Pick<ToolSchema, "name" | "description">,
  opts: ProviderToolDescriptionOptions,
): string {
  const description = describedTool(schema, opts);
  return isToldOfSystemTurns(opts.providerId, opts.model)
    ? inSystemTurnWording(description)
    : description;
}

function describedTool(
  schema: Pick<ToolSchema, "name" | "description">,
  opts: ProviderToolDescriptionOptions,
): string {
  const lean = isLeanPromptForModel(opts.providerId, opts.model);
  const mainAgent = opts.mainAgent ?? true;
  switch (schema.name) {
    case "Agent":
      return buildAgentDescription({
        lean,
        mainAgent,
        delegationCostFirst:
          opts.model !== undefined && weighsDelegationCostFirst(opts.providerId, opts.model),
      });
    case "Workflow":
      return buildWorkflowDescription(opts.workflowSizeGuideline);
    case "Read":
      return getReadToolDescription({ lean });
    case "Edit":
      return editToolDescription({ lean });
    case "AskUserQuestion":
      return getAskUserQuestionToolDescription({ lean });
    case "Skill":
      return getSkillToolDescription({ lean });
    case "Bash":
      return getBashPrompt({ lean, mainAgent });
    case "Monitor":
      return getMonitorDescription();
    case "Write":
      return writeToolDescription({ lean });
    case "WebFetch":
      return getWebFetchDescription({ lean });
    default:
      return schema.description;
  }
}

export function providerToolDeclarations(
  provider: TurnProvider,
  config?: UserConfig,
  opts: {
    model?: string;
    sessionId?: string;
    mainAgent?: boolean;
    permissionRules?: readonly PermissionRule[];
    multiProvider?: boolean;
    eagerTools?: boolean;
    /** The current turn opted in at submission, independently of the saved preference. */
    workflowRequested?: boolean;
    /** The conversation being sent; the skills it invoked bring their tools. */
    messages?: readonly Message[];
  } = {},
): ProviderToolDeclaration[] {
  // The session's setting when the caller carries it; config only covers callers
  // outside a session context.
  const multiProvider = opts.multiProvider ?? config?.multiProvider === true;
  const descriptionOpts: ProviderToolDescriptionOptions = {
    providerId: provider.id,
    ...(opts.model !== undefined ? { model: opts.model } : {}),
    mainAgent: opts.mainAgent ?? true,
    workflowSizeGuideline: config?.workflowSizeGuideline,
  };
  const excludedBase = adapterExcludedBaseTools(provider.promptAdapter());
  const generateImageActive = isImageGenerationAvailable(
    config ?? DEFAULT_CONFIG,
    provider.id,
    opts.sessionId,
  );
  const workflowActive = opts.workflowRequested || isWorkflowEnabled(config ?? DEFAULT_CONFIG);
  const implemented = implementedToolNames();
  const route = opts.model === undefined ? undefined : { provider: provider.id, model: opts.model };
  const schemas = [
    ...declaredSchemasForOverrides(
      {
        ...provider.deferredOverrides(),
        alwaysDeclare: opts.eagerTools
          ? [...implemented]
          : generateImageActive
            ? ["GenerateImage"]
            : [],
      },
      implemented,
      undefined,
      route,
    ),
    ...skillSchemasForOverrides(
      provider.deferredOverrides(),
      implemented,
      invokedSkillTools(opts.messages ?? []),
      route,
    ),
    ...declaredMcpSchemas(opts.permissionRules ?? [], opts.eagerTools),
  ]
    .filter((schema) => !opts.eagerTools || schema.name !== "ToolSearch")
    .filter((schema) => !excludedBase.has(schema.name))
    .filter((schema) => schema.name !== "GenerateImage" || generateImageActive)
    .filter((schema) => schema.name !== "Workflow" || workflowActive);
  const defersTools = isClaudeMessagesRoute(provider.id) && !opts.eagerTools;
  if (defersTools) insertDeferredToolPlaceholder(schemas);
  const activeDeferred = new Set(activeDeferredToolNames());

  return schemas.map((schema) => {
    const description = providerToolDescription(schema, descriptionOpts);
    if (schema.name === "Agent") {
      const agentSchema = buildAgentInputSchema(
        provider.id,
        multiProvider,
        descriptionOpts.mainAgent,
      );
      return toProviderTool({ ...schema, description, inputSchema: agentSchema });
    }
    if (schema.name === "Bash") {
      return toProviderTool({
        ...schema,
        description,
        inputSchema: buildBashInputSchema(descriptionOpts.mainAgent),
      });
    }
    return toProviderTool({
      ...schema,
      description,
      ...(defersTools && activeDeferred.has(schema.name) ? { defer_loading: true as const } : {}),
    });
  });
}

const DEFERRED_TOOL_PLACEHOLDER: ToolSchema & { defer_loading: true } = {
  name: "DeferredToolPlaceholder",
  description:
    "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
  inputSchema: { type: "object", properties: {} },
  defer_loading: true,
};

function insertDeferredToolPlaceholder(
  schemas: Array<ToolSchema | (ToolSchema & { defer_loading: true })>,
): void {
  const writeIndex = schemas.findIndex((schema) => schema.name === "Write");
  schemas.splice(writeIndex < 0 ? schemas.length : writeIndex, 0, DEFERRED_TOOL_PLACEHOLDER);
}

function implementedToolNames(): Set<string> {
  return new Set(toolsRegistry.list().map((handler) => handler.schema.name));
}

function declaredMcpSchemas(
  permissionRules: readonly PermissionRule[],
  eagerTools = false,
): {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}[] {
  const active = new Set(activeDeferredToolNames());
  return toolsRegistry
    .list()
    .map((handler) => handler.schema)
    .filter(
      (schema) =>
        isMcpToolName(schema.name) &&
        (eagerTools || active.has(schema.name)) &&
        !hasWholeToolDenyRule(permissionRules, schema.name),
    );
}

function toProviderTool(schema: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  defer_loading?: boolean;
}): ProviderToolDeclaration {
  const raw = schema.inputSchema;
  const inputSchema =
    typeof raw.type === "string" ? raw : { type: "object", properties: {}, ...raw };
  return {
    name: schema.name,
    description: schema.description,
    input_schema: inputSchema,
    ...(schema.defer_loading === true ? { defer_loading: true } : {}),
  };
}
