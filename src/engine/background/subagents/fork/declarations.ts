import { mcpServerSpecName, type SubagentDef } from "@/engine/agents/registry.ts";
import {
  STRUCTURED_OUTPUT_TOOL_DESCRIPTION,
  STRUCTURED_OUTPUT_TOOL_NAME,
} from "@/engine/background/subagents/structured-output.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import * as providers from "@/engine/providers/registry.ts";
import type { ToolSchema } from "@/engine/tools/contract.ts";
import { activeDeferredToolNames, declaredSchemasForOverrides } from "@/engine/tools/deferred.ts";
import { buildAgentInputSchema } from "@/engine/tools/dynamic/Agent.ts";
import { buildBashInputSchema } from "@/engine/tools/dynamic/Bash.ts";
import { toolAvailableForRoute } from "@/engine/tools/index.ts";
import * as toolRegistry from "@/engine/tools/registry.ts";
import type { AssembledTurnSnapshot, ProviderToolDeclaration } from "@/engine/translator/index.ts";
import {
  type ProviderToolDescriptionOptions,
  providerToolDescription,
} from "@/engine/translator/tools.ts";
import { isMcpToolName } from "@/kernel/mcp/index.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";
import { inheritedParentTurn } from "./parent-turn.ts";
import { isAllowedInForkDeclarations } from "./tool-gates.ts";
import type { ForkSpec } from "./types.ts";

type RegisteredSchema = ReturnType<typeof toolRegistry.list>[number]["schema"];

function forkToolDescription(
  name: string,
  description: string,
  opts: Omit<ProviderToolDescriptionOptions, "mainAgent">,
): string {
  return providerToolDescription({ name, description }, { ...opts, mainAgent: false });
}

export function toMcpDeclaration(schema: RegisteredSchema): ProviderToolDeclaration {
  return {
    name: schema.name,
    description: schema.description,
    input_schema:
      typeof schema.inputSchema.type === "string"
        ? schema.inputSchema
        : { type: "object", properties: {}, ...schema.inputSchema },
  };
}

export function announcedMcpDeclarations(): ProviderToolDeclaration[] {
  const active = new Set(activeDeferredToolNames());
  return toolRegistry
    .list()
    .map((h) => h.schema)
    .filter((s) => isMcpToolName(s.name) && active.has(s.name))
    .map(toMcpDeclaration);
}

export function mcpDeclarationsForDef(
  def: SubagentDef,
  allowSet: Set<string> | null,
): ProviderToolDeclaration[] {
  const mcpSchemas = toolRegistry
    .list()
    .map((h) => h.schema)
    .filter((s) => isMcpToolName(s.name));
  const granted = new Map<string, (typeof mcpSchemas)[number]>();
  // An unmatched spec is not an error here: an inline server config is loaded
  // into the fork's own namespace at spawn, never into this global registry,
  // and a named server that failed to connect is reported by the spawn path.
  for (const server of def.mcpServers ?? []) {
    const prefix = `mcp__${mcpServerSpecName(server)}__`;
    for (const s of mcpSchemas.filter((s) => s.name.startsWith(prefix))) granted.set(s.name, s);
  }
  if (allowSet === null) {
    const active = new Set(activeDeferredToolNames());
    for (const s of mcpSchemas) {
      if (active.has(s.name)) granted.set(s.name, s);
    }
  } else {
    for (const name of granted.keys()) allowSet.add(name);
  }
  return [...granted.values()].map(toMcpDeclaration);
}

const NAMED_SUBAGENT_TOOL_ORDER = [
  "Agent",
  "Bash",
  "Edit",
  "Read",
  "ReportFindings",
  "Skill",
  "ToolSearch",
  "DeferredToolPlaceholder",
  "Write",
] as const;

const DEFERRED_TOOL_PLACEHOLDER: ProviderToolDeclaration = {
  name: "DeferredToolPlaceholder",
  description:
    "Reserved placeholder that keeps deferred tool loading active; never call this tool.",
  input_schema: { type: "object", properties: {} },
  defer_loading: true,
};

function inputSchemaForSubagent(schema: ToolSchema, ctx: RequestContext): Record<string, unknown> {
  if (schema.name === "Agent") {
    return buildAgentInputSchema(ctx.provider, ctx.multiProvider === true, false);
  }
  if (schema.name === "Bash") {
    return buildBashInputSchema(false);
  }
  return typeof schema.inputSchema.type === "string"
    ? schema.inputSchema
    : { type: "object", properties: {}, ...schema.inputSchema };
}

function toSubagentDeclaration(schema: ToolSchema, ctx: RequestContext): ProviderToolDeclaration {
  return {
    name: schema.name,
    description: forkToolDescription(schema.name, schema.description, {
      providerId: ctx.provider,
      model: ctx.model,
    }),
    input_schema: inputSchemaForSubagent(schema, ctx),
  };
}

function isSkillToolName(name: string): boolean {
  return toolRegistry.getNamespace(name)?.startsWith("skill:") ?? false;
}

export function withStructuredOutputDeclaration(
  declarations: ProviderToolDeclaration[],
  outputSchema: Record<string, unknown>,
): ProviderToolDeclaration[] {
  return [
    ...declarations.filter((declaration) => declaration.name !== STRUCTURED_OUTPUT_TOOL_NAME),
    {
      name: STRUCTURED_OUTPUT_TOOL_NAME,
      description: STRUCTURED_OUTPUT_TOOL_DESCRIPTION,
      input_schema: outputSchema,
    },
  ];
}

/**
 * A fork that carries the parent turn declares the parent's tools exactly as
 * the parent's last request did, in its order and with its descriptions, so
 * its requests open with the parent's cached prefix. Tools a fork may not run
 * stay declared and are refused when called. Only what the fork loads with its
 * own ToolSearch is added, after the parent's tools.
 */
function inheritedForkDeclarations(
  parentTurn: AssembledTurnSnapshot,
  spec: ForkSpec,
  ctx: RequestContext,
): ProviderToolDeclaration[] {
  const declarations = [...parentTurn.tools];
  const ownLoads = new Set(activeDeferredToolNames(ctx.agentOwnerId));
  const implemented = new Set(toolRegistry.list().map((handler) => handler.schema.name));
  const loadedSchemas = [
    ...declaredSchemasForOverrides(
      providers.get(ctx.provider).deferredOverrides(),
      implemented,
      ctx.agentOwnerId,
      ctx,
    ),
    ...toolRegistry
      .list()
      .map((handler) => handler.schema)
      .filter((schema) => isMcpToolName(schema.name)),
  ];
  for (const schema of loadedSchemas) {
    if (
      !ownLoads.has(schema.name) ||
      !isAllowedInForkDeclarations(schema.name, spec.allowSet, spec, ctx.agentOwnerId) ||
      declarations.some((declaration) => declaration.name === schema.name)
    ) {
      continue;
    }
    declarations.push(toSubagentDeclaration(schema, ctx));
  }
  // A fork moved to a route that loads no deferred tools drops the placeholder
  // that keeps deferred loading on.
  const defersTools = isClaudeMessagesRoute(ctx.provider);
  return declarations.filter(
    (declaration) =>
      toolAvailableForRoute(declaration.name, ctx) &&
      (defersTools || declaration.name !== DEFERRED_TOOL_PLACEHOLDER.name),
  );
}

export function buildSubagentBaseDeclarations(
  spec: ForkSpec,
  ctx: RequestContext,
  parentTurn: AssembledTurnSnapshot | undefined = inheritedParentTurn(spec, ctx),
): {
  parentTurn: AssembledTurnSnapshot | undefined;
  declarations: ProviderToolDeclaration[];
} {
  if (parentTurn) {
    return { parentTurn, declarations: inheritedForkDeclarations(parentTurn, spec, ctx) };
  }

  const provider = providers.get(ctx.provider);
  const implemented = new Set(toolRegistry.list().map((handler) => handler.schema.name));
  // Fresh-context agents never saw the parent transcript: only their OWN
  // ToolSearch loads count toward declared deferred extras.
  const activeDeferred = new Set(activeDeferredToolNames(ctx.agentOwnerId));
  const schemasByName = new Map(
    declaredSchemasForOverrides(
      provider.deferredOverrides(),
      implemented,
      ctx.agentOwnerId,
      ctx,
    ).map((schema) => [schema.name, schema]),
  );
  const declarations: ProviderToolDeclaration[] = [];
  for (const name of NAMED_SUBAGENT_TOOL_ORDER) {
    if (name === "DeferredToolPlaceholder") {
      if (isClaudeMessagesRoute(provider.id)) declarations.push(DEFERRED_TOOL_PLACEHOLDER);
      continue;
    }
    const schema = schemasByName.get(name);
    if (
      schema === undefined ||
      !isAllowedInForkDeclarations(name, spec.allowSet, spec, ctx.agentOwnerId)
    ) {
      continue;
    }
    declarations.push({
      name,
      description: forkToolDescription(name, schema.description, {
        providerId: provider.id,
        model: ctx.model,
      }),
      input_schema: inputSchemaForSubagent(schema, ctx),
    });
  }

  for (const handler of toolRegistry.list()) {
    const { schema } = handler;
    if (
      !isSkillToolName(schema.name) ||
      !isAllowedInForkDeclarations(schema.name, spec.allowSet, spec, ctx.agentOwnerId) ||
      declarations.some((declaration) => declaration.name === schema.name)
    ) {
      continue;
    }
    declarations.push({
      name: schema.name,
      description: forkToolDescription(schema.name, schema.description, {
        providerId: provider.id,
        model: ctx.model,
      }),
      input_schema:
        typeof schema.inputSchema.type === "string"
          ? schema.inputSchema
          : { type: "object", properties: {}, ...schema.inputSchema },
    });
  }
  for (const schema of declaredSchemasForOverrides(
    provider.deferredOverrides(),
    implemented,
    ctx.agentOwnerId,
    ctx,
  )) {
    if (
      !activeDeferred.has(schema.name) ||
      !isAllowedInForkDeclarations(schema.name, spec.allowSet, spec, ctx.agentOwnerId) ||
      declarations.some((declaration) => declaration.name === schema.name)
    ) {
      continue;
    }
    declarations.push(toSubagentDeclaration(schema, ctx));
  }
  for (const handler of toolRegistry.list()) {
    const { schema } = handler;
    if (
      !isMcpToolName(schema.name) ||
      !activeDeferred.has(schema.name) ||
      !isAllowedInForkDeclarations(schema.name, spec.allowSet, spec, ctx.agentOwnerId) ||
      declarations.some((declaration) => declaration.name === schema.name)
    ) {
      continue;
    }
    declarations.push(toSubagentDeclaration(schema, ctx));
  }
  for (const declaration of spec.extraDeclarations ?? []) {
    if (!declarations.some((existing) => existing.name === declaration.name)) {
      declarations.push(declaration);
    }
  }
  return {
    parentTurn,
    declarations: declarations.filter((declaration) =>
      toolAvailableForRoute(declaration.name, ctx),
    ),
  };
}
