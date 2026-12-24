import { agentMessageEntry } from "@/engine/agents/agent-message.ts";
import { inboxMessageNotification } from "@/engine/agents/inbox.ts";
import { wrapNotificationForModel } from "@/engine/background/tasks/notification.ts";
import {
  type DrainedNotification,
  type DrainResult,
  type EmitItem,
  ProjectionError,
  type ScheduledFire,
} from "@/engine/queue/priority.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import type { ContentBlock, ToolResultContentBlock } from "@/kernel/std/types/message.ts";

function wantsLlm(item: EmitItem): boolean {
  return item.target === "llm_request" || item.target === "both";
}

function wantsTranscript(item: EmitItem): boolean {
  return item.target === "transcript" || item.target === "both";
}

function transcriptIdFor(item: EmitItem, suffix?: string): string {
  return suffix === undefined ? `eq_${item.id}` : `eq_${item.id}_${suffix}`;
}

function projectToolResult(item: EmitItem & { payload: { kind: "tool_result" } }): {
  llm: ContentBlock[];
  transcript: TranscriptEntry[];
} {
  const llm: ContentBlock[] = wantsLlm(item)
    ? [
        {
          type: "tool_result",
          tool_use_id: item.payload.toolUseId,
          content:
            typeof item.payload.content === "string"
              ? item.payload.content
              : (item.payload.content as unknown as ToolResultContentBlock[]),
          ...(item.payload.isError === true ? { is_error: true } : {}),
        },
      ]
    : [];
  return { llm, transcript: [] };
}

function projectToolResultInterrupt(
  item: EmitItem & { payload: { kind: "tool_result_interrupt" } },
): { llm: ContentBlock[]; transcript: TranscriptEntry[] } {
  const llm: ContentBlock[] = wantsLlm(item)
    ? [
        {
          type: "tool_result",
          tool_use_id: item.payload.toolUseId,
          content: item.payload.content,
          is_error: true,
        },
      ]
    : [];
  const transcript: TranscriptEntry[] = wantsTranscript(item)
    ? [
        {
          id: transcriptIdFor(item),
          kind: "system",
          text: item.payload.content,
        },
      ]
    : [];
  return { llm, transcript };
}

function projectTaskNotification(item: EmitItem & { payload: { kind: "task_notification_xml" } }): {
  llm: ContentBlock[];
  transcript: TranscriptEntry[];
} {
  // A notification reaches the model inside the reminder envelope, whether it
  // opens a turn or is folded into a running one, so it never reads as words
  // the user typed.
  const llm: ContentBlock[] = wantsLlm(item)
    ? [{ type: "text", text: wrapNotificationForModel(item.payload.text) }]
    : [];
  const summary = item.payload.summary ?? item.payload.text;
  const transcript: TranscriptEntry[] = wantsTranscript(item)
    ? [
        {
          id: transcriptIdFor(item),
          kind: "task_notice",
          text: summary,
          ...(item.payload.isError === true ? { isError: true } : {}),
        },
      ]
    : [];
  return { llm, transcript };
}

type AgentMessageItem = EmitItem & { payload: { kind: "agent_message" } };

// The model reads a delivered message as the notification it always has; the screen
// gets a row of its own that names who wrote it.
function projectAgentMessage(item: AgentMessageItem): {
  llm: ContentBlock[];
  transcript: TranscriptEntry[];
} {
  const notification = agentMessageNotification(item);
  const { llm } = projectTaskNotification({
    ...item,
    payload: { kind: "task_notification_xml", text: notification.text },
  });
  const transcript: TranscriptEntry[] = wantsTranscript(item)
    ? [agentMessageEntry(transcriptIdFor(item), notification.agentMessage)]
    : [];
  return { llm, transcript };
}

function agentMessageNotification(
  item: AgentMessageItem,
): DrainedNotification & { agentMessage: NonNullable<DrainedNotification["agentMessage"]> } {
  const { message, addressing } = item.payload;
  return {
    text: inboxMessageNotification(message),
    agentMessage: { addressing, body: message.message },
  };
}

/** What a drain persists for an item the model read as a notification, or null for any other. */
function drainedNotification(item: EmitItem): DrainedNotification | null {
  const receipt = item.notificationId === undefined ? {} : { notificationId: item.notificationId };
  if (item.payload.kind === "task_notification_xml") {
    const { text, agentRun } = item.payload;
    return {
      text,
      ...receipt,
      ...(agentRun ? { agentRun } : {}),
    };
  }
  if (item.payload.kind === "agent_message") {
    return { ...agentMessageNotification(item as AgentMessageItem), ...receipt };
  }
  return null;
}

function projectUserInterruptMessage(
  item: EmitItem & { payload: { kind: "user_interrupt_message" } },
): { llm: ContentBlock[]; transcript: TranscriptEntry[] } {
  const llm: ContentBlock[] = wantsLlm(item) ? [{ type: "text", text: item.payload.text }] : [];
  const transcript: TranscriptEntry[] = wantsTranscript(item)
    ? [
        {
          id: transcriptIdFor(item),
          kind: "system",
          text: item.payload.text,
        },
      ]
    : [];
  return { llm, transcript };
}

function projectForkEvent(item: EmitItem & { payload: { kind: "fork_event" } }): {
  llm: ContentBlock[];
  transcript: TranscriptEntry[];
} {
  void item;
  return { llm: [], transcript: [] };
}

function projectItem(item: EmitItem): {
  llm: ContentBlock[];
  transcript: TranscriptEntry[];
} {
  switch (item.payload.kind) {
    case "tool_result":
      return projectToolResult(item as EmitItem & { payload: { kind: "tool_result" } });
    case "tool_result_interrupt":
      return projectToolResultInterrupt(
        item as EmitItem & { payload: { kind: "tool_result_interrupt" } },
      );
    case "task_notification_xml":
      return projectTaskNotification(
        item as EmitItem & { payload: { kind: "task_notification_xml" } },
      );
    case "agent_message":
      return projectAgentMessage(item as AgentMessageItem);
    case "user_interrupt_message":
      return projectUserInterruptMessage(
        item as EmitItem & { payload: { kind: "user_interrupt_message" } },
      );
    case "fork_event":
      return projectForkEvent(item as EmitItem & { payload: { kind: "fork_event" } });
    default:
      throw new ProjectionError(
        `unknown EmitPayload kind: ${(item.payload as { kind: string }).kind}`,
        item,
      );
  }
}

export function projectDrain(items: readonly EmitItem[]): DrainResult {
  if (items.length === 0) {
    return {
      llmBlocks: [],
      transcriptEntries: [],
      consumedIds: [],
      notifications: [],
    };
  }
  const llmBlocks: ContentBlock[] = [];
  const transcriptEntries: TranscriptEntry[] = [];
  const consumedIds: string[] = [];
  const notifications: DrainedNotification[] = [];
  const scheduledFires: ScheduledFire[] = [];
  for (const item of items) {
    const projected = projectItem(item);
    const notification = projected.llm.length > 0 ? drainedNotification(item) : null;
    if (notification !== null) notifications.push(notification);
    if (
      item.payload.kind === "user_interrupt_message" &&
      item.payload.scheduledFire !== undefined &&
      projected.llm.length > 0
    ) {
      scheduledFires.push({ kind: item.payload.scheduledFire, prompt: item.payload.text });
    }
    for (const block of projected.llm) llmBlocks.push(block);
    for (const entry of projected.transcript) transcriptEntries.push(entry);
    consumedIds.push(item.id);
  }
  return {
    llmBlocks,
    transcriptEntries,
    consumedIds,
    notifications,
    ...(scheduledFires.length > 0 ? { scheduledFires } : {}),
  };
}
