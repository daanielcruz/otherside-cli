import { canSendPdfNatively } from "@/engine/model/facts/capabilities-runtime.ts";
import {
  buildGeminiRequest,
  encodeGeminiToolName,
  geminiSanitizeSchema,
  translateGeminiResponse,
} from "@/engine/providers/_shared/gemini-wire.ts";
import { readRawToolDecl } from "@/engine/providers/_shared/tool-decl.ts";
import { checkAccountAccess, stopOnSuspension } from "@/engine/providers/antigravity/access.ts";
import {
  type AntigravityModelSpec,
  resolveAntigravityModel,
} from "@/engine/providers/antigravity/models.ts";
import { acceptedSystemText } from "@/engine/providers/antigravity/system-text.ts";
import {
  encodeToolSchema,
  sortToolPayloads,
} from "@/engine/providers/antigravity/tool-encoding.ts";
import {
  type AntigravityTurnIds,
  codeAssistSessionId,
  lastExecutionId,
  lastStepIndex,
  priorModelRequests,
  turnIds,
} from "@/engine/providers/antigravity/turn.ts";
import { INTERRUPT_MESSAGE } from "@/engine/queue/runtime/interruption-text.ts";
import type { TranslatedEvent } from "@/kernel/std/stream/content-idle-timeout.ts";
import { ProviderHttpError } from "@/kernel/std/types/error-meta.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

export interface AntigravityBodyExtras {
  sessionContext?: string | undefined;
}

// Labels go out in key order.
function buildLabels(
  spec: AntigravityModelSpec,
  ids: AntigravityTurnIds,
  request: Record<string, unknown>,
  lastExecution: string | undefined,
): Record<string, string> {
  const usedClaude = spec.usedClaude ? "true" : "false";
  // Every non-gemini family (claude, gpt-oss) trips this; gemini models don't.
  const usedNonGemini = spec.wireModel.startsWith("gemini") ? "false" : "true";
  return {
    cascade_id: ids.conversationId,
    ...(lastExecution ? { last_execution_id: lastExecution } : {}),
    last_step_index: String(lastStepIndex(request)),
    model_enum: spec.modelEnum,
    request_id: `${ids.trajectoryId}-${priorModelRequests(request)}`,
    root_cascade_id: ids.rootConversationId,
    trajectory_id: ids.trajectoryId,
    used_claude: usedClaude,
    used_claude_conservative: usedClaude,
    used_non_gemini_model: usedNonGemini,
  };
}

function buildGenerationConfig(
  ctx: RequestContext,
  spec: AntigravityModelSpec,
): Record<string, unknown> {
  const includeThoughts = ctx.disableThinking !== true && ctx.suppressThinkingSummary !== true;
  return {
    maxOutputTokens: spec.maxOutputTokens,
    thinkingConfig:
      spec.thinkingLevel !== undefined
        ? { includeThoughts, thinkingLevel: spec.thinkingLevel }
        : { includeThoughts, thinkingBudget: spec.thinkingBudget },
  };
}

/**
 * Recursively walks the schema and normalizes anyOf/oneOf combinators.
 * The provider schema converter rejects anyOf/oneOf for anthropic models,
 * so we flatten these into a simpler representation for Claude models.
 */
export function flattenChoiceCombinators(node: unknown): unknown {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return node;
  }
  const obj = { ...(node as Record<string, unknown>) };

  if (obj.properties && typeof obj.properties === "object" && !Array.isArray(obj.properties)) {
    const properties = { ...(obj.properties as Record<string, unknown>) };
    for (const [k, v] of Object.entries(properties)) {
      properties[k] = flattenChoiceCombinators(v);
    }
    obj.properties = properties;
  }

  if (obj.items !== undefined) {
    obj.items = Array.isArray(obj.items)
      ? obj.items.map(flattenChoiceCombinators)
      : flattenChoiceCombinators(obj.items);
  }

  if (Array.isArray(obj.allOf)) {
    obj.allOf = obj.allOf.map(flattenChoiceCombinators);
  }

  for (const key of ["anyOf", "oneOf"] as const) {
    if (Array.isArray(obj[key])) {
      const branches = (obj[key] as unknown[]).map(flattenChoiceCombinators);
      delete obj[key];

      if (branches.length > 0) {
        let commonType: string | null = null;
        let canMerge = true;
        const enumValues: unknown[] = [];
        let hasMissingEnum = false;

        for (const branch of branches) {
          if (!branch || typeof branch !== "object" || Array.isArray(branch)) {
            canMerge = false;
            break;
          }
          const bObj = branch as Record<string, unknown>;
          const bType = bObj.type;
          if (typeof bType !== "string") {
            canMerge = false;
            break;
          }

          if (commonType === null) {
            commonType = bType;
          } else if (commonType !== bType) {
            canMerge = false;
            break;
          }

          if (Array.isArray(bObj.enum)) {
            enumValues.push(...bObj.enum);
          } else {
            hasMissingEnum = true;
          }
        }

        if (canMerge && commonType !== null) {
          obj.type = commonType;
          if (!hasMissingEnum) {
            obj.enum = Array.from(new Set(enumValues));
          } else {
            delete obj.enum;
          }
        } else {
          // If mixed/unmergeable, we already deleted obj[key].
          // Keep other keys.
        }
      }
    }
  }

  return obj;
}

// Every function goes out in one `functionDeclarations` entry, each declaration
// keyed name -> description -> parameters.
function buildAntigravityToolEntries(
  tools: unknown[],
  spec: AntigravityModelSpec,
): Array<Record<string, unknown>> {
  const declarations: Array<Record<string, unknown>> = [];
  for (const tool of tools) {
    const fields = readRawToolDecl(tool);
    if (!fields) continue;
    const decl: Record<string, unknown> = { name: encodeGeminiToolName(fields.name) };
    if (fields.description !== undefined) decl.description = fields.description;
    let parameters = geminiSanitizeSchema(fields.parameters);
    if (spec.usedClaude) {
      parameters = flattenChoiceCombinators(parameters);
    }
    decl.parameters = encodeToolSchema(parameters);
    declarations.push(decl);
  }
  return declarations.length > 0 ? [{ functionDeclarations: declarations }] : [];
}

export function translateRequestAntigravity(
  ctx: RequestContext,
  messages: Message[],
  tools: unknown[],
  extras: AntigravityBodyExtras = {},
): unknown {
  const spec = resolveAntigravityModel(ctx.model, ctx.effort);
  const ids = turnIds(ctx.sessionId, ctx.agentOwnerId);
  const built = buildGeminiRequest({
    ctx,
    messages,
    tools: [], // antigravity builds its own per-function tool entries below
    thinkingConfig: null,
    sessionContext: extras.sessionContext,
    framing: {
      replayThinking: true,
      wrapToolOutput: true,
      joinUserText: true,
      closesInput: (text) => text.trimEnd() === INTERRUPT_MESSAGE,
      alwaysSignFunctionCall: true,
      // Gemini replies and their tool results are model-authored steps; other
      // families send tool results back as the user.
      toolResultsAsModel: spec.wireModel.startsWith("gemini"),
      signFinalText: true,
      targetUsedClaude: spec.usedClaude,
      supportsPdf: canSendPdfNatively(ctx.provider, ctx.model),
    },
  });
  const base = built.body;

  const request: Record<string, unknown> = { contents: sortToolPayloads(base.contents) };
  if (built.systemText.length > 0) {
    request.systemInstruction = {
      role: "user",
      parts: [{ text: acceptedSystemText(built.systemText) }],
    };
  }
  const toolEntries = buildAntigravityToolEntries(tools, spec);
  if (toolEntries.length > 0) request.tools = toolEntries;
  request.labels = buildLabels(
    spec,
    ids,
    request,
    lastExecutionId(ctx.sessionId, ctx.agentOwnerId, request),
  );
  request.generationConfig = buildGenerationConfig(ctx, spec);
  request.sessionId = codeAssistSessionId(ids);
  return request;
}

export function translateResponseAntigravity(
  raw: AsyncIterable<Uint8Array>,
): AsyncIterable<TranslatedEvent> {
  const account = checkAccountAccess();
  function fail(status: number, body: string): never {
    stopOnSuspension(account, status, body);
    throw new ProviderHttpError({ provider: "antigravity", status, body });
  }
  return translateGeminiResponse(raw, {
    onRateLimit: (body) => fail(429, body),
    onHttpError: fail,
  });
}
