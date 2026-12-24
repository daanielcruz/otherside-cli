import { withSlashCommandLine } from "@/engine/session/command-invocation.ts";
import { compactionSummaryRefFromUnknown } from "@/engine/session/compact/summary-spill.ts";
import type { ContentBlock } from "@/kernel/std/types/message.ts";
import { isRecord, nullableNonNegativeFiniteOrUndefined } from "@/kernel/std/value-guards.ts";
import {
  compactionSummaryFromEnvelope,
  nonNegativeInt,
  objectRecord,
  preservedMessagesFromUnknown,
  preservedSegmentFromUnknown,
  SYNTHETIC_MODEL,
} from "./reader.ts";
import type {
  AssistantMessageRecord,
  AssistantRequestUsage,
  AttachmentRecord,
  CompactionMarkRecord,
  ForeignAttachment,
  ForeignMessageEnvelope,
  GoalStatusAttachment,
  QueuedCommandAttachment,
  SessionRecord,
  Timestamp,
} from "./schema.ts";
import { nowIso, providerFromModelId } from "./schema.ts";

/**
 * Decodes transcript lines written by a foreign client (no `_os` sidecar):
 * envelope dialect mapping, command-markup stripping, and agent-result folding.
 */

/**
 * The account a foreign line's reasoning is stamped with. It names no account of
 * this machine, so every provider's replay gate drops the block: the text is for
 * reading only.
 */
export const FOREIGN_PRODUCER_ACCOUNT = "external-client";

export function recordsFromForeignLine(obj: Record<string, unknown>): SessionRecord[] {
  const env = obj as ForeignMessageEnvelope;
  const ts = typeof env.timestamp === "string" ? env.timestamp : nowIso();
  if (env.type === "attachment") {
    const attachment = obj.attachment;
    if (!attachment || typeof attachment !== "object") return [];
    const rec: AttachmentRecord = {
      type: "attachment",
      ts,
      ...(typeof env.uuid === "string" ? { uuid: env.uuid } : {}),
      attachment: attachment as GoalStatusAttachment | QueuedCommandAttachment | ForeignAttachment,
    };
    if (env.isSidechain === true) rec.isSidechain = true;
    return [rec];
  }
  if (env.isMeta === true) return [];
  const records = conversationRecordsFromForeignLine(obj, env, ts);
  return env.isSidechain === true ? records.map(markSidechain) : records;
}

/** A subagent transcript's lines are all side-chain; the reader that opens it lifts the mark. */
function markSidechain(record: SessionRecord): SessionRecord {
  switch (record.type) {
    case "user_message":
    case "assistant_message":
    case "tool_call":
    case "tool_result":
      return { ...record, isSidechain: true };
    default:
      return record;
  }
}

function conversationRecordsFromForeignLine(
  obj: Record<string, unknown>,
  env: ForeignMessageEnvelope,
  ts: Timestamp,
): SessionRecord[] {
  if (env.type === "summary") {
    if (typeof env.summary !== "string") return [];
    return [
      { type: "compaction_mark", ts, summary_ref: compactionSummaryRefFromUnknown(env.summary) },
    ];
  }
  if (env.type === "system" && obj.subtype === "compact_boundary") {
    const meta = objectRecord(obj.compactMetadata);
    const rec: CompactionMarkRecord = {
      type: "compaction_mark",
      ts,
      summary_ref: compactionSummaryRefFromUnknown(compactionSummaryFromEnvelope(obj)),
    };
    if (typeof obj.uuid === "string") rec.uuid = obj.uuid;
    if (meta?.trigger === "manual" || meta?.trigger === "auto") rec.trigger = meta.trigger;
    if (typeof meta?.preTokens === "number") rec.preTokens = meta.preTokens;
    const preservedSegment = preservedSegmentFromUnknown(meta?.preservedSegment);
    if (preservedSegment) rec.preservedSegment = preservedSegment;
    const preservedMessages = preservedMessagesFromUnknown(meta?.preservedMessages);
    if (preservedMessages) rec.preservedMessages = preservedMessages;
    if (typeof obj.logicalParentUuid === "string") rec.leafUuid = obj.logicalParentUuid;
    return [rec];
  }
  if (env.type === "user") {
    const content = env.message?.content;
    if (typeof content === "string") {
      const cleaned = stripCommandMarkup(content);
      if (cleaned === null) return [];
      return [{ type: "user_message", ts, content: cleaned }];
    }
    if (Array.isArray(content)) {
      return mapForeignUserBlocks(content as Record<string, unknown>[], ts);
    }
    return [];
  }
  if (env.type === "assistant") {
    const content = env.message?.content;
    if (!Array.isArray(content)) return [];
    return mapForeignAssistantBlocks(content as Record<string, unknown>[], ts, obj);
  }
  return [];
}

function mapForeignUserBlocks(blocks: Record<string, unknown>[], ts: Timestamp): SessionRecord[] {
  const out: SessionRecord[] = [];
  const textParts: string[] = [];
  const inlineImages: ContentBlock[] = [];
  for (const block of blocks) {
    const t = typeof block.type === "string" ? block.type : null;
    if (t === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      continue;
    }
    if (t === "image" && isRecord(block.source)) {
      inlineImages.push(block as unknown as ContentBlock);
      continue;
    }
    if (t === "tool_result") {
      const callId = typeof block.tool_use_id === "string" ? block.tool_use_id : "";
      if (!callId) continue;
      const isError = block.is_error === true;
      const result = flattenToolResultContent(block.content);
      out.push({
        type: "tool_result",
        ts,
        call_id: callId,
        result: result ?? "",
        is_error: isError,
      });
    }
  }
  const cleaned = textParts.length > 0 ? stripCommandMarkup(textParts.join("\n")) : null;
  if (cleaned !== null || inlineImages.length > 0) {
    out.unshift({
      type: "user_message",
      ts,
      content: cleaned ?? "",
      ...(inlineImages.length > 0 ? { inlineImages } : {}),
    });
  }
  return out;
}

function flattenToolResultContent(content: unknown): unknown {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return content;
  if (
    content.some((block) => isRecord(block) && (block.type === "pdf" || block.type === "image"))
  ) {
    return content;
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const obj = block as Record<string, unknown>;
    if (obj.type === "text" && typeof obj.text === "string") parts.push(obj.text);
  }
  if (parts.length === 0) return content.length === 0 ? content : "";
  const agent = parseAgentResultMeta(parts);
  if (agent !== null) return JSON.stringify(agent);
  return parts.join("\n");
}

const AGENT_USAGE_RE =
  /<usage>\s*total_tokens:\s*(\d+)\s+tool_uses:\s*(\d+)\s+duration_ms:\s*(\d+)\s*<\/usage>/;

function parseAgentResultMeta(parts: string[]): Record<string, unknown> | null {
  const last = parts[parts.length - 1] ?? "";
  if (parts.length === 1 && /Async agent launched successfully/.test(last)) {
    return { status: "backgrounded" };
  }
  const m = last.match(AGENT_USAGE_RE);
  if (!m) return null;
  const tokens = Number(m[1]);
  const toolUses = Number(m[2]);
  const durationMs = Number(m[3]);
  return {
    status: "completed",
    totalToolUseCount: Number.isFinite(toolUses) ? toolUses : 0,
    totalTokens: Number.isFinite(tokens) ? tokens : 0,
    totalDurationMs: Number.isFinite(durationMs) ? durationMs : 0,
  };
}

const STRIPPABLE_BLOCKS: RegExp[] = [
  /<command-message>[\s\S]*?<\/command-message>/gi,
  /<command-args>[\s\S]*?<\/command-args>/gi,
  /<command-stdin>[\s\S]*?<\/command-stdin>/gi,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/gi,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/gi,
  /<task-notification>[\s\S]*?<\/task-notification>/gi,
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<user-prompt-submit-hook>[\s\S]*?<\/user-prompt-submit-hook>/gi,
];

export function stripCommandMarkup(text: string): string | null {
  let work = withSlashCommandLine(text);
  for (const re of STRIPPABLE_BLOCKS) work = work.replace(re, "");
  work = work.replace(/\n{3,}/g, "\n\n").trim();
  return work.length === 0 ? null : work;
}

function mapForeignAssistantBlocks(
  blocks: Record<string, unknown>[],
  ts: Timestamp,
  envelope?: Record<string, unknown>,
): SessionRecord[] {
  const out: SessionRecord[] = [];
  const textParts: string[] = [];
  let thinking: string | undefined;
  const message =
    envelope?.message && typeof envelope.message === "object"
      ? (envelope.message as Record<string, unknown>)
      : undefined;
  const rawModel = typeof message?.model === "string" ? message.model : undefined;
  const model = rawModel === SYNTHETIC_MODEL ? undefined : rawModel;
  const provider = model ? providerFromModelId(model) : undefined;
  for (const block of blocks) {
    const t = typeof block.type === "string" ? block.type : null;
    if (t === "text" && typeof block.text === "string") {
      textParts.push(block.text);
      continue;
    }
    // Another client's signature never travels: only the reasoning text, for reading.
    if (
      t === "thinking" &&
      typeof block.thinking === "string" &&
      block.thinking.trim().length > 0
    ) {
      thinking = thinking ? `${thinking}\n${block.thinking}` : block.thinking;
      continue;
    }
    if (t === "tool_use") {
      const callId = typeof block.id === "string" ? block.id : "";
      const name = typeof block.name === "string" ? block.name : "";
      if (!callId || !name) continue;
      out.push({
        type: "tool_call",
        ts,
        tool_name: name,
        args: block.input ?? {},
        call_id: callId,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
      });
    }
  }
  // Every line gets a message record: it carries the response's reasoning text and
  // its usage, which the chain reader keeps on the first line of each response only.
  const rec: AssistantMessageRecord = {
    type: "assistant_message",
    ts,
    ...(typeof envelope?.uuid === "string" ? { uuid: envelope.uuid } : {}),
    content: textParts.join("\n").trim(),
    ...(thinking ? { thinking, producedAccount: FOREIGN_PRODUCER_ACCOUNT } : {}),
    ...(foreignUsageToStamp(message?.usage) ?? {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
  };
  out.unshift(rec);
  return out;
}

function foreignUsageToStamp(usage: unknown): { usage: AssistantRequestUsage } | undefined {
  if (!usage || typeof usage !== "object") return undefined;
  const raw = usage as Record<string, unknown>;
  const stamp: AssistantRequestUsage = {
    input_tokens: nonNegativeInt(raw.input_tokens),
    output_tokens: nonNegativeInt(raw.output_tokens),
    thought_tokens: 0,
    cache_creation_input_tokens: nonNegativeInt(raw.cache_creation_input_tokens),
    cache_read_input_tokens: nonNegativeInt(raw.cache_read_input_tokens),
    request_count: 1,
  };
  const hasTokens =
    stamp.input_tokens > 0 ||
    stamp.output_tokens > 0 ||
    stamp.cache_creation_input_tokens > 0 ||
    stamp.cache_read_input_tokens > 0;
  const contextTokens = nullableNonNegativeFiniteOrUndefined(raw.contextTokens);
  if (contextTokens !== undefined) {
    stamp.contextTokens = contextTokens;
    if (!hasTokens) stamp.request_count = 0;
  }
  return hasTokens || contextTokens !== undefined ? { usage: stamp } : undefined;
}
