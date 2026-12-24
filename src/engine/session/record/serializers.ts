import { OTHERSIDE_VERSION } from "@/boot/version.ts";
import { readCompactionSummaryText } from "@/engine/session/compact/summary-spill.ts";
import { getRuntimeKind } from "@/kernel/std/proc/runtime-mode.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { toolResultIsErrorField, withoutSpeech } from "@/kernel/std/types/message.ts";
import { isProviderId, type ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { isExtraSignInId } from "@/kernel/storage/extra-sign-ins.ts";
import type {
  AssistantMessageRecord,
  AssistantRequestUsage,
  CompactionMarkRecord,
  OsCompactionSidecar,
  OsSidecar,
  SessionMetaRecord,
  SessionRecord,
  SessionStamp,
  UserMessageRecord,
} from "./schema.ts";
import { isTranscriptLinked, normalizeRecordRoute } from "./schema.ts";
import type { SessionChain } from "./state.ts";

interface SerializedLine {
  type: string;
  uuid: string;
  parentUuid?: string | null;
  timestamp?: string;
  isSidechain?: boolean;
  agentId?: string;
  entrypoint?: string;
  requestId?: string;
  isMeta?: boolean;
  message?: Record<string, unknown>;
  _os: OsSidecar | SessionRecord;
  [key: string]: unknown;
}

const SYNTHETIC_MODEL = "<synthetic>";

function newUuid(): string {
  return crypto.randomUUID();
}

export function recordToLine(r: SessionRecord): string {
  return JSON.stringify(r);
}

export function serializeRecord(
  r: SessionRecord,
  chain: SessionChain,
  stamp: SessionStamp,
): string {
  const line = upstreamLineFor(r, chain, stamp);
  return JSON.stringify(line);
}

function upstreamLineFor(
  r: SessionRecord,
  chain: SessionChain,
  stamp: SessionStamp,
): SerializedLine {
  const sidechain = "isSidechain" in r && r.isSidechain === true;
  const agentId = "agentId" in r ? (r as { agentId?: string }).agentId : undefined;
  const presetUuid =
    "uuid" in r && typeof (r as { uuid?: unknown }).uuid === "string"
      ? (r as { uuid: string }).uuid
      : null;
  const base = (os: OsSidecar | SessionRecord): SerializedLine => {
    const uuid = presetUuid ?? newUuid();
    // Sidechain records are serialized only via the dedicated per-fork chain
    // (appendAgentRecordRaw → rawChainFor(`${sessionId}/${agentId}`)), never the
    // main session chain — so threading them through `chain` here cannot
    // contaminate main-session parentUuid linkage, and the per-fork transcript
    // gets a real parentUuid chain (first line null, rest threaded) instead of an
    // all-null collapse.
    const parentUuid = chain.headUuid;
    if (isTranscriptLinked(r.type)) chain.headUuid = uuid;
    const out: SerializedLine = {
      type: "system",
      uuid,
      parentUuid,
      userType: "external",
      timestamp: r.ts,
      sessionId: stamp.sessionId,
      cwd: stamp.cwd,
      version: stamp.version ?? OTHERSIDE_VERSION,
      _os: os,
    };
    if (stamp.gitBranch) out.gitBranch = stamp.gitBranch;
    if (sidechain) out.isSidechain = true;
    if (agentId) out.agentId = agentId;
    return out;
  };

  const applyMessageExtras = (
    out: SerializedLine,
    record: { entrypoint?: string; requestId?: string; isMeta?: boolean },
  ): void => {
    const entrypoint = record.entrypoint ?? getRuntimeKind() ?? undefined;
    if (entrypoint) out.entrypoint = entrypoint;
    if (record.requestId) out.requestId = record.requestId;
    if (record.isMeta === true) out.isMeta = true;
  };

  if (r.type === "user_message") {
    const out = base(userSidecar(r));
    out.type = "user";
    out.message = { role: "user", content: userContentBlocks(r) };
    if (r.permissionMode) out.permissionMode = r.permissionMode;
    applyMessageExtras(out, r);
    return out;
  }
  if (r.type === "api_error") {
    const out = base(r);
    out.type = "assistant";
    out.isApiErrorMessage = true;
    out.error = r.error;
    if (r.truncatedAfterOutput) out.truncatedAfterOutput = true;
    out.message = {
      id: out.uuid,
      type: "message",
      role: "assistant",
      model: SYNTHETIC_MODEL,
      content: [{ type: "text", text: r.content }],
      stop_reason: "stop_sequence",
      stop_sequence: "",
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    };
    applyMessageExtras(out, r);
    return out;
  }
  if (r.type === "assistant_message") {
    const out = base(assistantSidecar(r));
    out.type = "assistant";
    out.message = assistantMessageShape(r, out.uuid, assistantContentBlocks(r));
    applyMessageExtras(out, r);
    return out;
  }
  if (r.type === "tool_call") {
    // The identity rides the sidecar, never the tool_use block: that block is a
    // wire shape and carries only the fields the wire defines.
    const sidecar = chainSidecar(r);
    if (r.mcpIdentity) sidecar.mcpIdentity = r.mcpIdentity;
    if (r.modelOnly) sidecar.modelOnly = true;
    const out = base(sidecar);
    out.type = "assistant";
    if (r.isMeta === true) out.isMeta = true;
    out.message = assistantMessageShape(r, out.uuid, [
      { type: "tool_use", id: r.call_id, name: r.tool_name, input: r.args ?? {} },
    ]);
    return out;
  }
  if (r.type === "tool_result") {
    // chainSidecar dual-writes agentRoute + legacy agentModel/agentProvider.
    const sidecar = chainSidecar(r);
    if (r.meta) sidecar.toolResultMeta = r.meta;
    if (r.nestedCalls && r.nestedCalls.length > 0) sidecar.nestedCalls = r.nestedCalls;
    if (r.modelOnly) sidecar.modelOnly = true;
    const out = base(sidecar);
    out.type = "user";
    if (r.isMeta === true) out.isMeta = true;
    out.toolUseResult = r.toolUseResult ?? r.result;
    out.message = {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: r.call_id,
          content: r.result ?? "",
          ...toolResultIsErrorField(r.is_error, r.meta),
        },
      ],
    };
    return out;
  }
  if (r.type === "compaction_mark") {
    const out = base(compactionSidecar(r));
    out.type = "system";
    out.subtype = "compact_boundary";
    out.content = "Conversation compacted";
    out.isMeta = false;
    out.level = "info";
    out.compactMetadata = {
      trigger: r.trigger === "manual" ? "manual" : "auto",
      preTokens: r.preTokens ?? 0,
      ...(r.preservedSegment ? { preservedSegment: r.preservedSegment } : {}),
      ...(r.preservedMessages ? { preservedMessages: r.preservedMessages } : {}),
    };
    const priorHead = typeof out.parentUuid === "string" ? out.parentUuid : undefined;
    const logicalParent = priorHead ?? r.leafUuid;
    if (logicalParent) out.logicalParentUuid = logicalParent;
    out.parentUuid = null;
    return out;
  }
  if (r.type === "attachment") {
    // Only the attachment reaches the model. Addressing and the answering agent's
    // route stay in the local sidecar.
    const sidecar = r.agentRoute ? chainSidecar(r) : {};
    if (r.agentMessage) sidecar.agentMessage = r.agentMessage;
    const out = base(sidecar);
    out.type = "attachment";
    out.attachment = r.attachment;
    return out;
  }
  if (r.type === "turn_completion") {
    const out = base({});
    out.type = "system";
    out.subtype = "turn_duration";
    out.durationMs = r.durationMs;
    return out;
  }
  if (r.type === "session_meta") {
    const out = base(configSidecar(r));
    out.type = "system";
    out.subtype = SESSION_CONFIG_SUBTYPE;
    return out;
  }
  const out = base(r);
  out.subtype = `otherside-${r.type.replace(/_/g, "-")}`;
  return out;
}

/** The subtype a session_meta record is stored under; readers that scan lines look for it. */
export const SESSION_CONFIG_SUBTYPE = "otherside-config";

function applyNormalizedRoute(
  out: OsSidecar,
  fields: {
    route?: { provider: string; model: string } | undefined;
    provider?: string | undefined;
    model?: string | undefined;
  },
): void {
  const normalized = normalizeRecordRoute(fields);
  if (normalized.route) out.route = normalized.route;
  if (normalized.provider) out.provider = normalized.provider;
  if (normalized.model) out.model = normalized.model;
}

function configSidecar(r: SessionMetaRecord): OsSidecar {
  const out: OsSidecar = {};
  applyNormalizedRoute(out, r);
  if (r.effort) out.effort = r.effort;
  if (r.fastMode !== undefined) out.fastMode = r.fastMode;
  if (r.ultracode !== undefined) out.ultracode = r.ultracode;
  if (r.remoteEnabled !== undefined) out.remoteEnabled = r.remoteEnabled;
  if (r.clientContext !== undefined) out.clientContext = r.clientContext;
  if (r.permissionMode !== undefined) out.permissionMode = r.permissionMode;
  if (r.signIns !== undefined) out.signIns = r.signIns;
  return out;
}

function userSidecar(r: UserMessageRecord): OsSidecar {
  const out: OsSidecar = {};
  applyNormalizedRoute(out, r);
  if (r.parentToolCallId) out.parentToolCallId = r.parentToolCallId;
  if (r.parentAgentId) out.parentAgentId = r.parentAgentId;
  if (typeof r.agentDepth === "number") out.agentDepth = r.agentDepth;
  if (r.pastedImages && r.pastedImages.length > 0) out.pastedImages = r.pastedImages;
  if (r.imagePasteIds && r.imagePasteIds.length > 0) out.imagePasteIds = r.imagePasteIds;
  if (r.attachments && r.attachments.length > 0) out.attachments = r.attachments;
  if (r.queueId) out.queueId = r.queueId;
  if (r.submissionId) out.submissionId = r.submissionId;
  if (r.isRemote) out.isRemote = true;
  if (r.fromVoice) out.fromVoice = true;
  if (r.speechAttached) out.speechAttached = true;
  if (r.modelOnly) out.modelOnly = true;
  if (r.agentMessage) out.agentMessage = r.agentMessage;
  if (r.modelContent) out.modelContent = withoutSpeech(r.modelContent);
  return out;
}

function chainSidecar(r: {
  route?: { provider: string; model: string } | undefined;
  provider?: string;
  model?: string;
  parentToolCallId?: string | undefined;
  parentAgentId?: string | undefined;
  agentDepth?: number | undefined;
  agentRoute?: { provider: string; model: string } | undefined;
  agentModel?: string | undefined;
  agentSignInId?: string | null;
}): OsSidecar {
  const out: OsSidecar = {};
  applyNormalizedRoute(out, r);
  if (r.parentToolCallId) out.parentToolCallId = r.parentToolCallId;
  if (r.parentAgentId) out.parentAgentId = r.parentAgentId;
  if (typeof r.agentDepth === "number") out.agentDepth = r.agentDepth;
  const agentRoute = coerceAgentRoute(r.agentRoute);
  if (agentRoute) {
    out.agentRoute = agentRoute;
    out.agentModel = agentRoute.model;
    out.agentProvider = agentRoute.provider;
    if (r.agentSignInId === null || isExtraSignInId(r.agentSignInId)) {
      out.agentSignInId = r.agentSignInId;
    }
  } else if (r.agentModel) {
    out.agentModel = r.agentModel;
  }
  return out;
}

function coerceAgentRoute(
  value: { provider: string; model: string } | undefined,
): ProviderModelRoute | undefined {
  if (!value || !isProviderId(value.provider) || value.model.length === 0) return undefined;
  return { provider: value.provider, model: value.model };
}

function assistantSidecar(r: AssistantMessageRecord): OsSidecar {
  const out = chainSidecar(r);
  if (r.producedAccount) out.producedAccount = r.producedAccount;
  if (r.carried) out.carried = true;
  const thoughtTokens = r.usage?.thought_tokens ?? 0;
  if (thoughtTokens > 0) out.thoughtTokens = thoughtTokens;
  if (r.usage) out.requestCount = r.usage.request_count;
  if (r.usage?.contextTokens !== undefined) out.contextTokens = r.usage.contextTokens;
  return out;
}

function compactionSidecar(r: CompactionMarkRecord): OsSidecar {
  const out: OsSidecar = {};
  applyNormalizedRoute(out, r);
  const compaction: OsCompactionSidecar = { summaryRef: readCompactionSummaryText(r.summary_ref) };
  if (r.version !== undefined) compaction.version = r.version;
  if (r.trigger !== undefined) compaction.trigger = r.trigger;
  if (r.preservedSegment !== undefined) compaction.preservedSegment = r.preservedSegment;
  if (r.preservedMessages !== undefined) compaction.preservedMessages = r.preservedMessages;
  if (r.preTokens !== undefined) compaction.preTokens = r.preTokens;
  if (r.preservedImages !== undefined) compaction.preservedImages = r.preservedImages;
  if (r.error !== undefined) compaction.error = r.error;
  if (r.rapidRefillCount !== undefined) compaction.rapidRefillCount = r.rapidRefillCount;
  if (r.consecutiveFailures !== undefined) compaction.consecutiveFailures = r.consecutiveFailures;
  if (r.includedVoiceCallTalk) compaction.includedVoiceCallTalk = true;
  if (r.continuationTexts !== undefined) compaction.continuationTexts = r.continuationTexts;
  if (r.loadedTools !== undefined) compaction.loadedTools = r.loadedTools;
  out.compaction = compaction;
  return out;
}

function assistantMessageShape(
  r: { model?: string; usage?: AssistantRequestUsage },
  uuid: string,
  content: unknown,
): Record<string, unknown> {
  return {
    id: uuid,
    role: "assistant",
    model: r.model ?? SYNTHETIC_MODEL,
    stop_reason: null,
    stop_sequence: null,
    type: "message",
    container: null,
    context_management: null,
    usage: upstreamUsageShape(r.usage),
    content,
  };
}

function upstreamUsageShape(usage: AssistantRequestUsage | undefined): Record<string, unknown> {
  return {
    input_tokens: usage?.input_tokens ?? 0,
    output_tokens: usage?.output_tokens ?? 0,
    cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: usage?.cache_read_input_tokens ?? 0,
    service_tier: null,
  };
}

function userContentBlocks(r: UserMessageRecord): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (r.content.length > 0) blocks.push({ type: "text", text: r.content });
  if (Array.isArray(r.inlineImages)) blocks.push(...r.inlineImages);
  return blocks;
}

function assistantContentBlocks(r: AssistantMessageRecord): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  if (r.thinking || r.thinkingSignature) {
    blocks.push({
      type: "thinking",
      thinking: r.thinking ?? "",
      ...(r.thinkingSignature ? { signature: r.thinkingSignature } : {}),
    });
  }
  const nonEmptyRuns = r.textRuns?.filter((run) => run.text.length > 0);
  if (nonEmptyRuns && nonEmptyRuns.length > 0) {
    for (const run of nonEmptyRuns) {
      blocks.push({
        type: "text",
        text: run.text,
        ...(run.phase !== undefined ? { phase: run.phase } : {}),
      });
    }
  } else if (r.content.length > 0) {
    blocks.push({ type: "text", text: r.content });
  }
  return blocks;
}
