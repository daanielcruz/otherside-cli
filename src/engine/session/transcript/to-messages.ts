import { readScheduledTaskFire } from "@/engine/background/cron/fire-record.ts";
import { loopTickUserBlocks, readLoopTick } from "@/engine/background/loop/tick.ts";
import { wrapNotificationForModel } from "@/engine/background/tasks/notification.ts";
import { buildPostCompactRehydration } from "@/engine/queue/index.ts";
import { readInstructionsLoaded } from "@/engine/queue/runtime/nested-memory.ts";
import {
  availabilityNoticeBlocks,
  readAvailabilityNoticeAttachment,
} from "@/engine/session/availability/delivery.ts";
import { isPreservedImageBlock } from "@/engine/session/compact/preserved-image-ledger.ts";
import { readCompactionSummaryText } from "@/engine/session/compact/summary-spill.ts";
import {
  openingNoticeBlocks,
  readOpeningNoticeAttachment,
} from "@/engine/session/opening/index.ts";
import type { AssistantMessageRecord, SessionRecord } from "@/engine/session/record/index.ts";
import { isCompactionBoundary } from "@/engine/session/record/index.ts";
import { usageSnapshotFromAssistantUsage } from "@/engine/session/state.ts";
import { taskNotificationFromAttachment } from "@/engine/session/transcript/record-format.ts";
import {
  foldTextIntoToolResult,
  isFoldableToolResult,
  type ToolResultBlock,
} from "@/engine/session/transcript/tool-result-fold.ts";
import { mergeContextUsageSnapshot } from "@/engine/session/usage/snapshot.ts";
import { nestedInstructionsReminder } from "@/harness/reminders/nested-instructions.ts";
import { compactSummaryUserMessage } from "@/harness/routines/compact/index.ts";
import { preserveResultBlocks } from "@/kernel/std/readable-result.ts";
import {
  assistantTextBlocksFromRuns,
  type ContentBlock,
  type Message,
  type MessageUsageSnapshot,
  toolResultIsErrorField,
} from "@/kernel/std/types/message.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isProviderId } from "@/kernel/std/types/provider-ids.ts";

export function sessionRecordsToMessages(
  records: SessionRecord[],
  options?: { readScope?: string | null; taskOwnerId?: string | null; cwd?: string },
): Message[] {
  const replacements = new Map<string, string>();
  for (const record of records) {
    if (record.type === "content_replacement") {
      replacements.set(record.toolUseId, record.replacement);
    }
  }
  const filtered = records.filter(
    (r) => r.type !== "api_error" && !("isSidechain" in r && r.isSidechain),
  );
  const resultByCallId = new Map<string, ContentBlock>();
  for (const record of filtered) {
    if (record.type !== "tool_result") continue;
    const replacement = replacements.get(record.call_id);
    resultByCallId.set(record.call_id, {
      type: "tool_result",
      tool_use_id: record.call_id,
      content: replacement !== undefined ? replacement : preserveResultBlocks(record.result),
      ...toolResultIsErrorField(record.is_error, record.meta),
    });
  }
  const messages: Message[] = [];
  let pendingToolCalls: { id: string; block: ContentBlock }[] | null = null;
  let pendingAssistantText: ContentBlock[] = [];
  let pendingUserBlocks: ContentBlock[] = [];
  let pendingProducedBy: ProviderId | undefined;
  let pendingProducedModel: string | undefined;
  let pendingProducedAccount: string | undefined;
  let pendingUsage: MessageUsageSnapshot | undefined;
  const flushUserBlocks = (): void => {
    if (pendingUserBlocks.length === 0) return;
    const last = messages[messages.length - 1];
    if (last && last.role === "user" && last.id === undefined) {
      last.content = [...last.content, ...pendingUserBlocks];
    } else {
      messages.push({ role: "user", content: pendingUserBlocks });
    }
    pendingUserBlocks = [];
  };
  const flushAssistantTurn = (): void => {
    const textBlocksToFlush = pendingAssistantText;
    const toolBlocks =
      pendingToolCalls && pendingToolCalls.length > 0
        ? pendingToolCalls.map((entry) => entry.block)
        : [];
    pendingAssistantText = [];
    if (
      textBlocksToFlush.length > 0 ||
      toolBlocks.length > 0 ||
      pendingUsage?.contextTokens !== undefined
    ) {
      const last = messages[messages.length - 1];
      const combined = [...textBlocksToFlush, ...toolBlocks];
      if (last && last.role === "assistant") {
        last.content = [...last.content, ...combined];
        if (pendingProducedBy) last.producedBy = pendingProducedBy;
        if (pendingProducedModel) last.producedModel = pendingProducedModel;
        if (pendingProducedAccount) last.producedAccount = pendingProducedAccount;
        if (pendingUsage) last.usage = mergeRestoredUsage(last.usage, pendingUsage);
      } else {
        const msg: Message = { role: "assistant", content: combined };
        if (pendingProducedBy) msg.producedBy = pendingProducedBy;
        if (pendingProducedModel) msg.producedModel = pendingProducedModel;
        if (pendingProducedAccount) msg.producedAccount = pendingProducedAccount;
        if (pendingUsage) msg.usage = pendingUsage;
        messages.push(msg);
      }
    }
    pendingProducedBy = undefined;
    pendingProducedModel = undefined;
    pendingProducedAccount = undefined;
    pendingUsage = undefined;
    if (pendingToolCalls && pendingToolCalls.length > 0) {
      for (const entry of pendingToolCalls) {
        const result = resultByCallId.get(entry.id);
        if (result) pendingUserBlocks.push(result);
      }
    }
    pendingToolCalls = null;
  };
  const stampTrailingAssistantUsage = (record: AssistantMessageRecord): void => {
    const last = messages[messages.length - 1];
    if (!last || last.role !== "assistant") return;
    if (record.usage) {
      const usage = usageSnapshotFromAssistantUsage(record.usage);
      if (!last.usage) last.usage = usage;
      else if (usage.contextTokens !== undefined)
        last.usage = { ...last.usage, contextTokens: usage.contextTokens };
    }
    if (!last.producedBy && isProviderId(record.provider)) last.producedBy = record.provider;
    if (!last.producedModel && record.model) last.producedModel = record.model;
    if (!last.producedAccount && record.producedAccount)
      last.producedAccount = record.producedAccount;
  };
  for (const record of filtered) {
    if (record.type === "tool_call") {
      if (pendingToolCalls === null) {
        // Deferred user blocks precede the next assistant batch, including tool-only rounds.
        flushUserBlocks();
        pendingToolCalls = [];
      }
      pendingToolCalls.push({
        id: record.call_id,
        block: {
          type: "tool_use",
          id: record.call_id,
          name: record.tool_name,
          input: record.args,
        },
      });
      continue;
    }
    if (record.type === "tool_result") continue;
    if (record.type === "assistant_message") {
      if (pendingToolCalls && pendingToolCalls.length > 0) flushAssistantTurn();
      const blocks = assistantRecordBlocks(record);
      if (blocks.length === 0) {
        const usage = record.usage ? usageSnapshotFromAssistantUsage(record.usage) : undefined;
        if (pendingAssistantText.length === 0 && messages.at(-1)?.role === "assistant") {
          stampTrailingAssistantUsage(record);
        } else if (usage?.contextTokens !== undefined) {
          pendingUsage = { ...(pendingUsage ?? usage), contextTokens: usage.contextTokens };
        }
        continue;
      }
      flushUserBlocks();
      pendingAssistantText.push(...blocks);
      if (isProviderId(record.provider)) pendingProducedBy = record.provider;
      if (record.model) pendingProducedModel = record.model;
      if (record.producedAccount) pendingProducedAccount = record.producedAccount;
      if (record.usage) {
        pendingUsage = mergeRestoredUsage(
          pendingUsage,
          usageSnapshotFromAssistantUsage(record.usage),
        );
      }
      continue;
    }
    flushAssistantTurn();
    if (record.type === "user_message") {
      const baseBlocks = textBlocks(record.content);
      const imageBlocks = Array.isArray(record.inlineImages) ? record.inlineImages : [];
      const merged: ContentBlock[] = record.modelContent ?? [...baseBlocks, ...imageBlocks];
      const inputId = record.submissionId ?? record.queueId;
      if (merged.length > 0 && inputId !== undefined) {
        flushUserBlocks();
        messages.push({ role: "user", content: merged, id: inputId });
      } else {
        if (merged.length > 0) pendingUserBlocks.push(...merged);
        flushUserBlocks();
      }
    } else if (record.type === "attachment") {
      const loopTick = readLoopTick(record.attachment);
      if (loopTick !== null) {
        pendingUserBlocks.push(...loopTickUserBlocks(loopTick));
        flushUserBlocks();
        continue;
      }
      const availability = readAvailabilityNoticeAttachment(record.attachment);
      if (availability !== null) {
        pendingUserBlocks.push(...availabilityNoticeBlocks(availability));
        continue;
      }
      const openingNotice = readOpeningNoticeAttachment(record.attachment);
      if (openingNotice !== null) {
        pendingUserBlocks.push(...openingNoticeBlocks(openingNotice));
        continue;
      }
      const instructions = readInstructionsLoaded(record.attachment);
      if (instructions !== null) {
        if (instructions.content !== undefined) {
          const text = nestedInstructionsReminder(instructions.path, instructions.content);
          pendingUserBlocks.push({ type: "text", text });
        }
        continue;
      }
      const scheduledFire = readScheduledTaskFire(record.attachment);
      if (scheduledFire !== null) {
        pendingUserBlocks.push({ type: "text", text: scheduledFire.prompt });
        flushUserBlocks();
        continue;
      }
      const notification = taskNotificationFromAttachment(record.attachment);
      if (notification !== null) {
        const notifText = wrapNotificationForModel(notification);
        const target = trailingToolResult(pendingUserBlocks, messages);
        if (target !== null) {
          foldTextIntoToolResult(target, notifText);
        } else {
          pendingUserBlocks.push({ type: "text", text: notifText });
        }
        flushUserBlocks();
      }
    } else if (record.type === "compaction_mark") {
      if (!isCompactionBoundary(record)) continue;
      flushUserBlocks();
      messages.length = 0;
      pendingToolCalls = null;
      pendingAssistantText = [];
      pendingUserBlocks = [];
      pendingProducedBy = undefined;
      pendingProducedModel = undefined;
      pendingUsage = undefined;
      const [summaryText, ...restoredTexts] = record.continuationTexts ?? [];
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text:
              summaryText ??
              compactSummaryUserMessage(readCompactionSummaryText(record.summary_ref), {
                includedVoiceCallTalk: record.includedVoiceCallTalk === true,
              }),
          },
        ],
      });
      const preserved = Array.isArray(record.preservedImages)
        ? record.preservedImages.filter(isPreservedImageBlock)
        : [];
      const { blocks: rehydrationBlocks } = buildPostCompactRehydration(
        preserved,
        summaryText === undefined ? options : { readScope: null, taskOwnerId: null },
      );
      const restoredBlocks: ContentBlock[] = [
        ...restoredTexts.map((text): ContentBlock => ({ type: "text", text })),
        ...rehydrationBlocks,
      ];
      if (restoredBlocks.length > 0) {
        messages.push({ role: "user", content: restoredBlocks });
      }
    }
  }
  flushAssistantTurn();
  flushUserBlocks();
  return padOrphanToolCalls(coalesceConsecutiveSameRole(messages));
}

function mergeRestoredUsage(
  previous: MessageUsageSnapshot | undefined,
  next: MessageUsageSnapshot,
): MessageUsageSnapshot {
  return { ...next, ...mergeContextUsageSnapshot(previous ?? next, next) };
}

function coalesceConsecutiveSameRole(messages: Message[]): Message[] {
  if (messages.length < 2) return messages;
  const out: Message[] = [];
  for (const msg of messages) {
    const last = out[out.length - 1];
    if (last && last.role === msg.role && last.id === msg.id) {
      out[out.length - 1] = {
        ...last,
        content: [...last.content, ...msg.content],
        ...(msg.usage?.contextTokens !== undefined
          ? { usage: { ...(last.usage ?? msg.usage), contextTokens: msg.usage.contextTokens } }
          : {}),
      };
    } else {
      out.push(msg);
    }
  }
  return out;
}

function padOrphanToolCalls(messages: Message[]): Message[] {
  const declaredToolUseIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "tool_use") declaredToolUseIds.add(block.id);
    }
  }
  const filtered: Message[] = [];
  for (const msg of messages) {
    if (msg.role !== "user") {
      filtered.push(msg);
      continue;
    }
    const kept = msg.content.filter(
      (block) => block.type !== "tool_result" || declaredToolUseIds.has(block.tool_use_id),
    );
    if (kept.length > 0) filtered.push({ ...msg, content: kept });
  }
  const resolved = new Set<string>();
  for (const msg of filtered) {
    for (const block of msg.content) {
      if (block.type === "tool_result") resolved.add(block.tool_use_id);
    }
  }
  const out: Message[] = [];
  for (let idx = 0; idx < filtered.length; idx++) {
    const msg = filtered[idx];
    if (msg === undefined) continue;
    if (msg.role !== "assistant") {
      out.push(msg);
      continue;
    }
    out.push(msg);
    const orphans: string[] = [];
    for (const block of msg.content) {
      if (block.type === "tool_use" && !resolved.has(block.id)) {
        orphans.push(block.id);
        resolved.add(block.id);
      }
    }
    if (orphans.length === 0) continue;
    const orphanBlocks = orphans.map((id) => ({
      type: "tool_result" as const,
      tool_use_id: id,
      content: "Interrupted by user",
      is_error: true,
    }));
    const next = filtered[idx + 1];
    if (next && next.role === "user") {
      out.push({ ...next, content: [...orphanBlocks, ...next.content] });
      idx += 1;
    } else {
      out.push({ role: "user", content: orphanBlocks });
    }
  }
  return out;
}

function textBlocks(text: string): ContentBlock[] {
  return text.length > 0 ? [{ type: "text", text }] : [];
}

function assistantRecordBlocks(record: AssistantMessageRecord): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  const thinking = record.thinking ?? "";
  const signature = record.thinkingSignature ?? "";
  if (thinking.length > 0 || signature.length > 0) {
    // The block carries the record's provenance: adjacent assistant messages
    // can merge during rebuild, and a merged message's stamp must not vouch
    // for a sibling producer's signed reasoning.
    blocks.push({
      type: "thinking",
      text: thinking,
      ...(signature ? { signature } : {}),
      ...(isProviderId(record.provider) ? { producedBy: record.provider } : {}),
      ...(record.model ? { producedModel: record.model } : {}),
      ...(record.producedAccount ? { producedAccount: record.producedAccount } : {}),
    });
  }
  blocks.push(...assistantTextBlocksFromRuns(record.textRuns, record.content));
  return blocks;
}

// Locate the tool_result a trailing sibling (a background-task notification)
// should fold into: the last block still pending, or — once those flushed — the
// last block of the current user message. Null when there is nothing to fold
// into (the sibling then stands alone as its own text block).
function trailingToolResult(pending: ContentBlock[], messages: Message[]): ToolResultBlock | null {
  const candidate =
    pending.length > 0 ? pending[pending.length - 1] : lastUserMessageTailBlock(messages);
  return isFoldableToolResult(candidate) ? candidate : null;
}

function lastUserMessageTailBlock(messages: Message[]): ContentBlock | undefined {
  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") return undefined;
  return last.content[last.content.length - 1];
}
