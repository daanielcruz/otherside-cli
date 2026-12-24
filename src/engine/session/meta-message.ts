import type { MetaEntry } from "@/engine/queue/meta-messages.ts";
import type { Message } from "@/kernel/std/types/message.ts";
import { appendRecord } from "./append.ts";
import type {
  Session,
  ToolCallRecord,
  ToolResultRecord,
  UserMessageRecord,
} from "./record/index.ts";

/** The route and permission mode in force when a meta message was written. */
export interface MetaMessageStamp {
  provider?: string | undefined;
  model?: string | undefined;
  permissionMode?: string | undefined;
}

/** A user message the model reads as conversation the user did not type. */
export function metaMessageRecord(
  content: string,
  ts: string,
  stamp: MetaMessageStamp,
): UserMessageRecord {
  return {
    type: "user_message",
    ts,
    content,
    isMeta: true,
    ...(stamp.provider ? { provider: stamp.provider } : {}),
    ...(stamp.model ? { model: stamp.model } : {}),
    ...(stamp.permissionMode ? { permissionMode: stamp.permissionMode } : {}),
  };
}

/** A meta message no surface shows: the transcript, a resume and the companion skip it. */
export function modelOnlyMessageRecord(
  content: string,
  ts: string,
  stamp: MetaMessageStamp,
): UserMessageRecord {
  return { ...metaMessageRecord(content, ts, stamp), modelOnly: true };
}

export type MetaEntryRecord = UserMessageRecord | ToolCallRecord | ToolResultRecord;

/** Session records for structured meta entries, preserving exact order for resume and compaction. */
export function metaEntryRecords(
  entries: readonly MetaEntry[],
  ts: string,
  stamp: MetaMessageStamp,
): MetaEntryRecord[] {
  const records: MetaEntryRecord[] = [];
  for (const entry of entries) {
    if (entry.kind === "text") {
      records.push(modelOnlyMessageRecord(entry.text, ts, stamp));
      continue;
    }
    records.push(
      {
        type: "tool_call",
        ts,
        call_id: entry.callId,
        tool_name: entry.toolName,
        args: entry.input,
        isMeta: true,
        modelOnly: true,
        ...(stamp.provider ? { provider: stamp.provider } : {}),
        ...(stamp.model ? { model: stamp.model } : {}),
      },
      {
        type: "tool_result",
        ts,
        call_id: entry.callId,
        result: entry.result,
        is_error: false,
        isMeta: true,
        modelOnly: true,
      },
    );
  }
  return records;
}

/** Conversation messages for structured meta entries, matching `sessionRecordsToMessages` shape. */
export function metaEntryMessages(entries: readonly MetaEntry[]): Message[] {
  const messages: Message[] = [];
  const pushUserBlock = (block: Message["content"][number]): void => {
    const last = messages.at(-1);
    if (last?.role === "user") last.content.push(block);
    else messages.push({ role: "user", content: [block] });
  };
  for (const entry of entries) {
    if (entry.kind === "text") {
      pushUserBlock({ type: "text", text: entry.text });
      continue;
    }
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: entry.callId, name: entry.toolName, input: entry.input }],
    });
    pushUserBlock({ type: "tool_result", tool_use_id: entry.callId, content: entry.result });
  }
  return messages;
}

/**
 * Joins meta messages to the conversation: the messages now, and their records to the
 * write queue before anything is awaited, so whatever is appended next lands after
 * them in both.
 */
export async function joinMetaMessages(
  session: Session,
  records: readonly UserMessageRecord[],
): Promise<void> {
  session.messages.push(
    ...records.map(
      (record): Message => ({
        role: "user",
        content: [{ type: "text", text: record.content }],
      }),
    ),
  );
  await Promise.all(records.map((record) => appendRecord(session, record)));
}
