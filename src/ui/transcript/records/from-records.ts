import { agentMessageEntry, agentMessageFromAttachment } from "@/engine/agents/agent-message.ts";
import {
  readScheduledTaskFire,
  scheduledTaskFireText,
} from "@/engine/background/cron/fire-record.ts";
import {
  foldLoopTick,
  loopTickFireText,
  loopTickFolds,
  readLoopTick,
} from "@/engine/background/loop/tick.ts";
import {
  type CommandForkLaunchRecord,
  readCommandForkLaunch,
} from "@/engine/background/subagents/command-fork-launch.ts";
import { goalVerdictEntry, readGoalVerdict } from "@/engine/queue/runtime/goal-verdict.ts";
import { TOOL_INTERRUPT_MESSAGE } from "@/engine/queue/runtime/interruption-text.ts";
import { readInstructionsLoaded } from "@/engine/queue/runtime/nested-memory.ts";
import { readTurnNotice } from "@/engine/queue/runtime/turn-notice.ts";
import {
  isCompactionBoundary,
  readLocalCommandEnvelope,
  readLocalCommandStdout,
  type SessionRecord,
} from "@/engine/session/index.ts";
import type { AttachmentRecord } from "@/engine/session/record/schema.ts";
import { agentRouteFields, nestedEntriesOf } from "@/engine/session/record/transcript-update.ts";
import type { McpCallIdentity } from "@/kernel/mcp/index.ts";
import { readableResult, shownToolResult } from "@/kernel/std/readable-result.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import { isProviderId, type ProviderModelRoute } from "@/kernel/std/types/provider-ids.ts";
import { turnCompletionText } from "@/ui/chrome/progress/index.ts";
import {
  askAnswerEntry,
  augmentAgentResult,
  formatToolInput,
  isCompactLocalCommand,
  resultToText,
  taskNoticeReplayTextFromNotification,
  taskNoticeTextFromNotification,
  taskNotificationFromAttachment,
  transcriptImagesFromRecord,
  userRecordRow,
} from "@/ui/transcript/records/entry-builders.ts";
import {
  planVoiceChatReplay,
  voiceChatEntries,
} from "@/ui/transcript/records/voice-chat-entries.ts";
import { SILENT_TOOL_NAME_SET } from "@/ui/transcript/tool-render/silent-tools.ts";
import type { TranscriptEntry } from "@/ui/transcript/types";

export { SILENT_TOOL_NAME_SET as SILENT_TOOL_NAMES } from "@/ui/transcript/tool-render/silent-tools.ts";

export interface TranscriptProjectionOptions {
  isRunning?: boolean;
  includeProducerMetadata?: boolean;
  includeThinking?: boolean;
  /**
   * Display text already made for a tool result, keyed by the result itself. Only a
   * caller whose records never change after reading may keep one across projections:
   * the text is reused for as long as the result object lives.
   */
  resultTexts?: WeakMap<object, string>;
}

export function sessionRecordsToTranscript(
  records: SessionRecord[],
  options: TranscriptProjectionOptions = {},
): TranscriptEntry[] {
  const {
    isRunning = false,
    includeProducerMetadata = false,
    includeThinking = false,
    resultTexts,
  } = options;
  const displayedResult = (result: unknown): string => {
    if (resultTexts === undefined || typeof result !== "object" || result === null) {
      return resultToText(readableResult(result));
    }
    const known = resultTexts.get(result);
    if (known !== undefined) return known;
    const text = resultToText(readableResult(result));
    resultTexts.set(result, text);
    return text;
  };
  const replacements = new Map<string, string>();
  for (const record of records) {
    if (record.type === "content_replacement") {
      replacements.set(record.toolUseId, record.replacement);
    }
  }
  const filtered = records.filter((r) => !("isSidechain" in r && r.isSidechain));
  const resolvedCallIds = new Set<string>();
  for (const record of filtered) {
    if (record.type === "tool_result") resolvedCallIds.add(record.call_id);
  }
  const callByCallId = new Map<
    string,
    {
      name: string;
      args: unknown;
      provider?: string;
      model?: string;
      mcpIdentity?: McpCallIdentity;
    }
  >();
  // A background agent's tool result is only the launch receipt; its real
  // outcome arrives later as a task-notification record. Index those by task
  // id so a replayed receipt can show the completion the live view showed.
  const notificationByTaskId = new Map<string, { text: string; record?: AttachmentRecord }>();
  for (const record of filtered) {
    if (record.type === "attachment") {
      const notification = taskNotificationFromAttachment(record.attachment);
      if (notification === null) continue;
      const taskId = notification.match(/<task-id>([^<]+)<\/task-id>/)?.[1]?.trim();
      if (taskId) notificationByTaskId.set(taskId, { text: notification, record });
    } else if (
      record.type === "user_message" &&
      record.content.trimStart().startsWith("<task-notification>")
    ) {
      const taskId = record.content.match(/<task-id>([^<]+)<\/task-id>/)?.[1]?.trim();
      if (taskId) notificationByTaskId.set(taskId, { text: record.content });
    }
  }
  const silentCallIds = new Set<string>();
  for (const record of filtered) {
    if (record.type === "tool_call") {
      callByCallId.set(record.call_id, {
        name: record.tool_name,
        args: record.args,
        ...(record.provider ? { provider: record.provider } : {}),
        ...(record.model ? { model: record.model } : {}),
        ...(record.mcpIdentity ? { mcpIdentity: record.mcpIdentity } : {}),
      });
      if (SILENT_TOOL_NAME_SET.has(record.tool_name)) silentCallIds.add(record.call_id);
    }
  }
  // A command's background fork is told apart by its launch marker — in a meta
  // message when the user ran the command, in the Skill result when the model
  // did — so its completion row replays with the answer it showed live.
  const commandNameByTaskId = new Map<string, string>();
  for (const record of filtered) {
    const launch = commandForkLaunchOf(record, (callId) => callByCallId.get(callId)?.name);
    if (launch !== null) commandNameByTaskId.set(launch.agentId, launch.name);
  }
  const replayedNoticeText = (notification: string): string => {
    const taskId = notification.match(/<task-id>([^<]+)<\/task-id>/)?.[1]?.trim();
    const commandName = taskId === undefined ? undefined : commandNameByTaskId.get(taskId);
    return taskNoticeReplayTextFromNotification(notification, commandName);
  };
  const hiddenLocalCommandIndices = new Set<number>();
  const compactLocalStdoutByIndex = new Map<number, string>();
  for (let i = 0; i < filtered.length - 1; i += 1) {
    const cur = filtered[i];
    const next = filtered[i + 1];
    if (cur?.type !== "user_message" || next?.type !== "user_message") continue;
    if (transcriptImagesFromRecord(cur).length > 0 || transcriptImagesFromRecord(next).length > 0) {
      continue;
    }
    const envelope = readLocalCommandEnvelope(cur);
    if (envelope === null || !isCompactLocalCommand(envelope.name)) continue;
    const stdout = readLocalCommandStdout(next);
    if (stdout === null) continue;
    hiddenLocalCommandIndices.add(i);
    compactLocalStdoutByIndex.set(i + 1, stdout);
  }
  const voiceChatReplay = planVoiceChatReplay(filtered);
  const entries: TranscriptEntry[] = [];
  filtered.forEach((record, index) => {
    const id = `rec_${index}`;
    const precedingVoice = voiceChatReplay.beforeIndex.get(index);
    if (precedingVoice !== undefined) entries.push(...precedingVoice);
    if (record.type === "user_message") {
      if (record.modelOnly === true) return;
      if (hiddenLocalCommandIndices.has(index)) return;
      const compactStdout = compactLocalStdoutByIndex.get(index);
      if (compactStdout !== undefined) {
        if (compactStdout.length > 0) {
          entries.push({
            id,
            kind: "compact_done",
            text: compactStdout,
            muted: true,
          });
        }
        return;
      }
      const row = userRecordRow(record);
      if (row === null) return;
      // The cancel path persists its marker as a user message so the model reads
      // it, but on screen it is the system row that hugs the block it cut short.
      // Replaying it as a user turn would open a block the live view never did.
      if (row.kind === "interruption") {
        entries.push({ id, kind: "system", text: record.content });
        return;
      }
      if (row.kind === "agent_message") {
        entries.push(agentMessageEntry(id, row.message));
        return;
      }
      if (row.kind === "task_notice") {
        entries.push({
          id,
          kind: "task_notice",
          text: replayedNoticeText(record.content),
          isError: /<status>(?:error|failed)<\/status>/.test(record.content),
        });
        return;
      }
      if (row.kind === "bash_input") {
        entries.push({
          id,
          kind: "bash_input",
          text: row.turn.command,
          resultMeta: {
            kind: "bash",
            status: "completed",
            // The persisted turn text carries no exit code; stderr-only output
            // still renders through the gutter either way.
            exit_code: 0,
            stdout: row.turn.stdout,
            stderr: row.turn.stderr,
          },
        });
        return;
      }
      entries.push({
        id,
        kind: "user",
        text: row.text,
        ...(typeof record.uuid === "string" ? { anchor: record.uuid } : {}),
        ...(row.images.length > 0 ? { images: row.images } : {}),
      });
      return;
    }
    if (record.type === "api_error") {
      entries.push({ id, kind: "api_error", text: record.content });
      return;
    }
    if (record.type === "assistant_message") {
      const thinking = record.thinking;
      const hasThinking = typeof thinking === "string" && thinking.trim().length > 0;
      const hasContent = record.content.trim().length > 0;
      if (!hasThinking && !hasContent) return;
      const producer = includeProducerMetadata
        ? producedFieldsFromParts(record.provider, record.model)
        : {};
      // Replayed thinking never rejoins the prompt-screen flow, but the detailed
      // reader is the explicit surface for it: without the flag, resumed
      // reasoning would be unreachable everywhere.
      if (hasThinking) {
        entries.push({
          id: `${id}_th`,
          kind: "thinking",
          text: thinking,
          ...(includeThinking ? {} : { detailOnly: true }),
          ...producer,
        });
      }
      if (hasContent) {
        entries.push({ id, kind: "assistant", text: record.content, ...producer });
      }
      return;
    }
    if (record.type === "tool_call") {
      if (record.modelOnly === true) return;
      if (resolvedCallIds.has(record.call_id) || silentCallIds.has(record.call_id)) return;
      const inputText = formatToolInput(record.args);
      // In a live view an unresolved call is in flight — show its elapsed
      // runtime like any running tool; in a replay it was interrupted.
      const startedMs = Date.parse(record.ts);
      entries.push({
        id: `${isRunning ? "t" : "r"}_${record.call_id}`,
        kind: "tool",
        title: record.tool_name,
        text: isRunning ? "" : TOOL_INTERRUPT_MESSAGE,
        ...(isRunning && Number.isFinite(startedMs) ? { startedAt: startedMs } : {}),
        isError: !isRunning,
        ...(inputText.length > 0 ? { input: inputText } : {}),
        ...(record.mcpIdentity ? { mcpIdentity: record.mcpIdentity } : {}),
        ...(includeProducerMetadata ? producedFieldsFromParts(record.provider, record.model) : {}),
      });
      return;
    }
    if (record.type === "tool_result") {
      if (record.modelOnly === true) return;
      const askCall = callByCallId.get(record.call_id);
      const replacement = replacements.get(record.call_id);
      if (askCall?.name === "AskUserQuestion") {
        const askEntry = askAnswerEntry(
          replacement !== undefined ? replacement : displayedResult(record.result),
          `aq_${record.call_id}`,
          record.meta,
        );
        if (askEntry) entries.push(askEntry);
        return;
      }
      if (silentCallIds.has(record.call_id)) return;
      const call = callByCallId.get(record.call_id);
      const toolName = call?.name ?? "Tool";
      const inputText = call ? formatToolInput(call.args) : "";
      let resultText: string;
      let noticeError: boolean | undefined;
      let backgrounded = false;
      let agentIdentity: Pick<AttachmentRecord, "agentRoute" | "agentSignInId"> = record;
      if (replacement !== undefined) {
        resultText = replacement;
      } else if (toolName === "Agent" && call) {
        const rawAgentText = displayedResult(record.result);
        const receiptAgentId = launchReceiptAgentId(rawAgentText);
        resultText = augmentAgentResult(displayedResult(shownToolResult(record)), call.args);
        const notification =
          receiptAgentId === null ? undefined : notificationByTaskId.get(receiptAgentId);
        if (notification !== undefined) {
          resultText = taskNoticeTextFromNotification(notification.text);
          noticeError = /<status>(?:error|failed)<\/status>/.test(notification.text);
          if (notification.record?.agentRoute) agentIdentity = notification.record;
        } else if (receiptAgentId !== null) {
          backgrounded = true;
        }
      } else {
        resultText = displayedResult(record.result);
      }
      entries.push({
        id: `r_${record.call_id}`,
        kind: "tool",
        title: toolName,
        text: resultText,
        isError: noticeError ?? record.is_error,
        ...(backgrounded ? { isBackgrounded: true } : {}),
        ...(inputText.length > 0 ? { input: inputText } : {}),
        ...(call?.mcpIdentity ? { mcpIdentity: call.mcpIdentity } : {}),
        ...(record.meta ? { resultMeta: record.meta } : {}),
        ...(record.nestedCalls ? { nested: nestedEntriesOf(record.nestedCalls) } : {}),
        ...(record.agentModel ? { agentModel: record.agentModel } : {}),
        ...(agentIdentity.agentRoute
          ? agentRouteFields({ ...agentIdentity.agentRoute, signInId: agentIdentity.agentSignInId })
          : {}),
        ...producedFieldsFromResult(record.meta, call, includeProducerMetadata),
      });
      return;
    }
    if (record.type === "attachment") {
      const voiceChat = voiceChatReplay.atIndex.get(index) ?? voiceChatEntries(id, record);
      if (voiceChat !== null) {
        entries.push(...voiceChat);
        return;
      }
      const loopTick = readLoopTick(record.attachment);
      if (loopTick !== null) {
        const line: TranscriptEntry = {
          id,
          kind: "system",
          text: loopTickFireText(loopTick, new Date(record.ts)),
          loopTick: true,
        };
        entries.splice(0, entries.length, ...foldLoopTick(entries, line, loopTickFolds(loopTick)));
        return;
      }
      if (readScheduledTaskFire(record.attachment) !== null) {
        entries.push({ id, kind: "system", text: scheduledTaskFireText(new Date(record.ts)) });
        return;
      }
      const verdict = readGoalVerdict(record.attachment);
      if (verdict !== null) {
        entries.push(goalVerdictEntry(id, verdict));
        return;
      }
      const loaded = readInstructionsLoaded(record.attachment);
      if (loaded !== null) {
        entries.push({ id, kind: "instructions_loaded", text: loaded.displayPath });
        return;
      }
      const notice = readTurnNotice(record.attachment);
      if (notice !== null) {
        entries.push({ id, kind: "system", text: notice.text, level: notice.level });
        return;
      }
      const agentMessage = agentMessageFromAttachment(record);
      if (agentMessage !== null) {
        entries.push(agentMessageEntry(id, agentMessage));
        return;
      }
      const notification = taskNotificationFromAttachment(record.attachment);
      if (notification !== null) {
        entries.push({
          id,
          kind: "task_notice",
          text: replayedNoticeText(notification),
          isError: /<status>(?:error|failed)<\/status>/.test(notification),
        });
      }
      return;
    }
    if (record.type === "compaction_mark") {
      if (isCompactionBoundary(record)) {
        entries.push({
          id,
          kind: "compaction",
          text: "Conversation compacted",
          muted: true,
        });
      } else {
        entries.push({
          id,
          kind: "compaction",
          text: record.error
            ? `Conversation compact failed — ${record.error}`
            : "Conversation compact failed",
          muted: true,
          isError: true,
        });
      }
      return;
    }
    if (record.type === "turn_completion") {
      entries.push({
        id,
        kind: "compact_done",
        text: turnCompletionText(record.durationMs, new Date(record.ts)),
        muted: true,
        endsTurn: true,
      });
    }
  });
  return entries;
}

// The receipt a background launch returns as its tool result; the agent id it
// names is the task id its completion notification will carry.
function launchReceiptAgentId(resultText: string): string | null {
  if (!resultText.startsWith("Async agent launched successfully")) return null;
  return resultText.match(/^agentId:\s*(\S+)/m)?.[1] ?? null;
}

function producedFieldsFromParts(
  provider: string | undefined,
  model: string | undefined,
): Pick<TranscriptEntry, "producedRoute" | "producedBy" | "producedModel"> {
  const route =
    provider !== undefined && isProviderId(provider) && model !== undefined
      ? ({ provider, model } satisfies ProviderModelRoute)
      : undefined;
  return {
    ...(route !== undefined ? { producedRoute: route } : {}),
    ...(provider !== undefined ? { producedBy: provider } : {}),
    ...(model !== undefined ? { producedModel: model } : {}),
  };
}

function producedFieldsFromCall(
  call: { provider?: string; model?: string } | undefined,
  include: boolean,
): Pick<TranscriptEntry, "producedRoute" | "producedBy" | "producedModel"> {
  if (!include || call === undefined) return {};
  return producedFieldsFromParts(call.provider, call.model);
}

/** A generated image was drawn by its generator, not by the model that asked for it. */
function producedFieldsFromResult(
  meta: ToolResultMeta | undefined,
  call: { provider?: string; model?: string } | undefined,
  include: boolean,
): Pick<TranscriptEntry, "producedRoute" | "producedBy" | "producedModel"> {
  if (include && meta?.kind === "generated_image") {
    return producedFieldsFromParts(meta.generator, meta.model);
  }
  return producedFieldsFromCall(call, include);
}

function commandForkLaunchOf(
  record: SessionRecord,
  toolNameOf: (callId: string) => string | undefined,
): CommandForkLaunchRecord | null {
  if (record.type === "user_message" && record.modelOnly === true) {
    return readCommandForkLaunch(record.content);
  }
  if (record.type === "tool_result" && toolNameOf(record.call_id) === "Skill") {
    return readCommandForkLaunch(resultToText(record.result));
  }
  return null;
}
