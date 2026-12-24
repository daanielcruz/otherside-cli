import {
  type BackgroundTask,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import { buildBackgroundShellReceipt } from "@/engine/background/tasks/notification.ts";
import {
  INTERRUPT_MARKER,
  INTERRUPT_MESSAGE,
  TOOL_INTERRUPT_MESSAGE,
} from "@/engine/queue/runtime/interruption-text.ts";
import type { AssistantMessageRecord, UserMessageRecord } from "@/engine/session/record/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import {
  type AssistantPhase,
  assistantTextBlocksFromRuns,
  type ContentBlock,
} from "@/kernel/std/types/message.ts";

/** A tool call the reply committed whose row had not opened when the turn stopped. */
export interface UndispatchedToolCall {
  id: string;
  title: string;
  input: string;
}

export interface InterruptionSnapshot {
  entries: readonly TranscriptEntry[];
  undispatchedTools?: readonly UndispatchedToolCall[] | undefined;
  partialText: string;
  partialTextRuns?: readonly { text: string; phase?: AssistantPhase }[] | undefined;
  committedLen: number;
  streamingId: string | null;
  currentTurnUserId: string | null;
  showFeedback: boolean;
  partialIdFallback: string;
  interruptId: string;
  provider: string;
  model: string;
  nowIso: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: ContentBlock[];
}

export interface UserMessage {
  role: "user";
  content: ContentBlock[];
}

export interface InterruptionResult {
  nextEntries: TranscriptEntry[];
  assistantMessageToPush: AssistantMessage | null;
  assistantRecordToAppend: AssistantMessageRecord | null;
  userMessageToPush: UserMessage | null;
  userRecordToAppend: UserMessageRecord | null;
}

function runningMainCommandsByCallId(): Map<string, BackgroundTask> {
  return new Map(
    listBackgroundTasks()
      .filter(
        (task) =>
          task.kind === "shell" &&
          task.mainCommand === true &&
          task.status === "running" &&
          task.queued !== true,
      )
      .map((task) => [task.parentToolCallId, task]),
  );
}

function markOpenToolEntriesInterrupted(
  entries: readonly TranscriptEntry[],
  mainCommands: ReadonlyMap<string, BackgroundTask>,
): TranscriptEntry[] {
  return entries.map((entry) => {
    if (entry.kind !== "tool" || !entry.id.startsWith("t_")) return entry;
    const callId = entry.id.slice(2);
    const shellTask = mainCommands.get(callId);
    if (shellTask !== undefined) {
      return {
        ...entry,
        id: `r_${callId}`,
        text: buildBackgroundShellReceipt(shellTask.id),
        input: entry.input ?? entry.text,
        isError: false,
        resultMeta: {
          kind: "bash",
          status: "background",
          shell_id: shellTask.id,
          main_command: true,
        },
      };
    }
    return {
      ...entry,
      id: `r_${callId}`,
      text: TOOL_INTERRUPT_MESSAGE,
      input: entry.input ?? entry.text,
      isError: true,
    };
  });
}

function hasOpenToolEntries(
  entries: readonly TranscriptEntry[],
  mainCommands: ReadonlyMap<string, BackgroundTask>,
): boolean {
  return entries.some(
    (entry) =>
      entry.kind === "tool" && entry.id.startsWith("t_") && !mainCommands.has(entry.id.slice(2)),
  );
}

export function computeInterruptionResult(snapshot: InterruptionSnapshot): InterruptionResult {
  const {
    entries,
    partialText,
    committedLen,
    streamingId,
    currentTurnUserId,
    showFeedback,
    partialIdFallback,
    interruptId,
    provider,
    model,
    nowIso,
  } = snapshot;

  const mainCommands = runningMainCommandsByCallId();
  const undispatchedTools = snapshot.undispatchedTools ?? [];
  const hadOpenTool = hasOpenToolEntries(entries, mainCommands) || undispatchedTools.length > 0;
  const clampedCommittedLen = Math.min(Math.max(0, committedLen), partialText.length);
  const partialDisplayText =
    clampedCommittedLen > 0 ? partialText.slice(clampedCommittedLen) : partialText;
  const hasInterruptedWork = partialText.length > 0 || currentTurnUserId !== null;
  const partialId = streamingId ?? partialIdFallback;

  const nextEntries = markOpenToolEntriesInterrupted(entries, mainCommands);
  if (partialDisplayText.length > 0) {
    nextEntries.push({
      id: partialId,
      kind: "assistant",
      text: partialDisplayText,
      ...(clampedCommittedLen > 0 ? { continuation: true } : {}),
    });
  }
  for (const call of undispatchedTools) {
    if (nextEntries.some((entry) => entry.id === `r_${call.id}`)) continue;
    nextEntries.push({
      id: `r_${call.id}`,
      kind: "tool",
      title: call.title,
      text: TOOL_INTERRUPT_MESSAGE,
      input: call.input,
      isError: true,
    });
  }
  if (showFeedback && !hadOpenTool && hasInterruptedWork) {
    nextEntries.push({ id: interruptId, kind: "system", text: INTERRUPT_MESSAGE });
  }

  const emitsAssistant = partialText.length > 0 && !hadOpenTool;
  // The marker stays in the conversation even when queued input goes next; only a
  // quiet stop (sending the queue now) leaves it out.
  const emitsUser = showFeedback && !hadOpenTool && hasInterruptedWork;
  const cleanRuns = snapshot.partialTextRuns
    ?.filter((run) => run.text.length > 0)
    .map((run) => ({
      text: run.text,
      ...(run.phase !== undefined ? { phase: run.phase } : {}),
    }));

  return {
    nextEntries,
    assistantMessageToPush: emitsAssistant
      ? {
          role: "assistant",
          content: assistantTextBlocksFromRuns(cleanRuns, partialText),
        }
      : null,
    assistantRecordToAppend: emitsAssistant
      ? {
          type: "assistant_message",
          ts: nowIso,
          content: partialText,
          ...(cleanRuns && cleanRuns.length > 0 ? { textRuns: cleanRuns } : {}),
          provider,
          model,
        }
      : null,
    userMessageToPush: emitsUser
      ? { role: "user", content: [{ type: "text", text: INTERRUPT_MARKER }] }
      : null,
    userRecordToAppend: emitsUser
      ? {
          type: "user_message",
          ts: nowIso,
          content: INTERRUPT_MARKER,
          provider,
          model,
          isMeta: true,
        }
      : null,
  };
}
