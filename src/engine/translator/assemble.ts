import { findModel, parseModelId } from "@/engine/model/catalog.ts";
import { delegationListing } from "@/engine/model/facts/available-models.ts";
import { knowledgeCutoffFor } from "@/engine/model/facts/knowledge-cutoff.ts";
import { midSystemPromotionFor } from "@/engine/model/facts/mid-system-promotion.ts";
import {
  isFableModel,
  isHaikuFamily,
  isSonnetModel,
  modelSupportsMidConversationSystem,
} from "@/engine/model/facts/model-family.ts";
import {
  modelConfirmsRiskyActions,
  modelPromptSections,
} from "@/engine/model/facts/prompt-sections.ts";
import { resolveOutputStyle } from "@/engine/output-styles/loader.ts";
import { isClaudeMessagesRoute } from "@/engine/providers/_shared/families.ts";
import {
  isLeanPromptForModel,
  isToldOfSystemTurns,
} from "@/engine/providers/_shared/prompt-tier.ts";
import { modelSkillListingMode } from "@/engine/skills/overrides.ts";
import { hasRequiredTool, list as listSkills } from "@/engine/skills/registry.ts";
import { agentRowsFromRegistry } from "@/engine/tools/dynamic/agent-roster.ts";
import {
  isMainConversation,
  openingModelListing,
  resolveTurnOpening,
} from "@/engine/translator/opening.ts";
import { sanitizeMessages } from "@/engine/translator/sanitize.ts";
import { providerToolDeclarations } from "@/engine/translator/tools.ts";
import type { AssembleArgs, ProviderTurn } from "@/engine/translator/types.ts";
import { buildHarness } from "@/harness/builder.ts";
import type { AgentRowData, LayerContext } from "@/harness/composer/injections.ts";
import { renderMemorySection } from "@/harness/core/memory-section.ts";
import type { SkillListingEntry } from "@/harness/reminders/reminders.ts";
import { loadRulesSync } from "@/kernel/permissions/persist.ts";

function supportsMidConversationSystem(ctx: AssembleArgs["ctx"]): boolean {
  if (!isClaudeMessagesRoute(ctx.provider)) return false;
  return modelSupportsMidConversationSystem(parseModelId(ctx.model).base);
}

function promotesMidSystem(ctx: AssembleArgs["ctx"]): boolean {
  return midSystemPromotionFor(ctx) !== "off";
}

function modelFamilyFor(model: string): LayerContext["modelFamily"] {
  const base = parseModelId(model).base;
  if (isFableModel(base)) return "fable";
  if (isSonnetModel(base)) return "sonnet";
  if (isHaikuFamily(base)) return "haiku";
  return "other";
}

function skillListing(declaredToolNames: ReadonlySet<string>): SkillListingEntry[] {
  return listSkills()
    .filter((s) => hasRequiredTool(s, declaredToolNames))
    .filter((s) => s.modelInvocable && modelSkillListingMode(s) !== "hidden")
    .map((s) => ({
      name: s.name,
      // A name-only override advertises the skill without its guidance.
      description: modelSkillListingMode(s) === "full" ? s.description : "",
      whenToUse: modelSkillListingMode(s) === "full" ? s.whenToUse : "",
      builtin: s.builtin,
    }));
}

function agentRows(): AgentRowData[] {
  return agentRowsFromRegistry().map((row) => ({
    agentType: row.agentType,
    whenToUse: row.whenToUse,
    ...(row.whenToUseLean !== undefined ? { whenToUseLean: row.whenToUseLean } : {}),
    toolsLabel: row.toolsLabel,
  }));
}

export function assembleProviderTurn(args: AssembleArgs): ProviderTurn {
  const { ctx, provider, messages, injections, config } = args;
  const permissionRules = loadRulesSync(ctx.cwd);
  const multiProvider = ctx.multiProvider ?? config.multiProvider === true;
  const tools = providerToolDeclarations(provider, config, {
    model: ctx.model,
    sessionId: ctx.sessionId,
    mainAgent: isMainConversation(ctx),
    permissionRules,
    multiProvider,
    messages,
    workflowRequested: args.workflowRequested ?? false,
    ...(args.eagerTools ? { eagerTools: true } : {}),
  });
  const declaredToolNames = new Set(tools.map((tool) => tool.name));
  const modelDisplayName = findModel({ provider: ctx.provider, model: ctx.model })?.displayName;
  const opening = resolveTurnOpening(ctx, {
    ...(args.currentDate !== undefined ? { currentDate: args.currentDate } : {}),
    ...(args.gitStatus !== undefined ? { gitStatus: args.gitStatus } : {}),
  });
  const memorySection = renderMemorySection(opening.files);
  const present = delegationListing(ctx, multiProvider);
  const modelListing = openingModelListing(opening, present.scope) ?? present;
  const lean = isLeanPromptForModel(provider.id, ctx.model);
  const harness = buildHarness({
    ctx: { ...ctx, multiProvider },
    promptAdapter: provider.promptAdapter(),
    facts: {
      config,
      outputStyle: resolveOutputStyle(config.outputStyle, ctx.cwd),
      emitAgentListing: declaredToolNames.has("Agent"),
      injections,
      promoteMidSystem: promotesMidSystem(ctx),
      supportsMidSystem: supportsMidConversationSystem(ctx),
      midSystemWording: isToldOfSystemTurns(ctx.provider, ctx.model),
      lean,
      modelFamily: modelFamilyFor(ctx.model),
      modelSections: modelPromptSections(ctx.model, lean),
      confirmsRiskyActions: modelConfirmsRiskyActions(ctx.model),
      availableModels: modelListing.providers,
      knowledgeCutoff: knowledgeCutoffFor(ctx.model),
      agentRows: agentRows(),
      memorySection,
      projectMemorySection: memorySection,
      skillListing: skillListing(declaredToolNames),
      ...(modelDisplayName !== undefined ? { modelDisplayName } : {}),
      ...(opening.currentDate !== undefined ? { currentDate: opening.currentDate } : {}),
      ...(opening.gitStatus !== undefined ? { gitStatus: opening.gitStatus } : {}),
      ...(opening.scratchpad !== undefined ? { scratchpad: opening.scratchpad } : {}),
    },
  });

  return {
    harness,
    messages: provider.composeMessages(
      harness,
      // Preserved tool_reference blocks must name tools declared in THIS
      // request's toolset; anything else (e.g. a tool since denied or no
      // longer declared) is stripped from the outgoing body only.
      sanitizeMessages(messages, {
        preserveToolReferences: isClaudeMessagesRoute(provider.id),
        declaredToolNames,
      }),
      ctx,
    ),
    tools,
  };
}
