import {
  type BackgroundTask,
  completeTask,
  get as getTask,
  startTask,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import { routeForkEventToTask } from "@/engine/background/tasks/progress.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { backgroundTaskNoticeData } from "@/ui/app/dispatch/string-view-background-completions.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import type { TranscriptPresentation } from "@/ui/transcript/presentation.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";

export const HELPER_CALL = "call_helper";
export const HELPER_TITLE = "Read notes.txt in project";
export const REQUEST =
  "What happened to notes.txt in the project folder since this morning, and is it still there?";
export const ACKNOWLEDGEMENT =
  "I'll have a helper read notes.txt in the project and tell you what it says.";
export const REASONING = "The user wants the project notes; a helper can read the file.";
export const RESULT_SAID = "notes.txt has one line: remember to review the build.";
export const RESULT_WRITTEN = "Details:\n\n- path: notes.txt\n- size: 1 line\n- changed: today";
export const RESULT = `${RESULT_SAID}\n\n${RESULT_WRITTEN}`;
export const ASKED_ALONE = "What time is it?";
export const ANSWERED_ALONE = "It is twenty to four.";
const TS = "2030-01-01T15:38:00.000Z";
const HELPER_ARGS = {
  description: HELPER_TITLE,
  subagent_type: "Explore",
  prompt: "Read notes.txt and report what it says.",
  run_in_background: true,
};
const LAUNCH_RESULT = JSON.stringify({
  status: "backgrounded",
  subagent_type: "Explore",
  description: HELPER_TITLE,
  totalToolUseCount: 0,
  totalTokens: 0,
  totalDurationMs: 0,
});

/** A background helper as a spoken request starts it, still running. */
export function startHelper(): BackgroundTask {
  return startTask({
    parentToolCallId: HELPER_CALL,
    agentName: "Explore",
    description: HELPER_TITLE,
    isBackgrounded: true,
    lifecycleMode: "detached",
  });
}

export function startHelperRead(task: BackgroundTask, toolCallId = "read_notes") {
  const input = { file_path: "notes.txt" };
  const toolName = "Read";
  routeForkEventToTask(task.id, {
    kind: "fork_tool_dispatch_start",
    forkId: task.id,
    parentToolCallId: task.parentToolCallId,
    toolCallId,
    toolName,
    input,
  });
  return {
    toolName,
    toolCallId,
    input,
    argsPreview: input.file_path,
    rule: null,
    source: { name: task.agentName, depth: 1 },
  };
}

export function finishHelper(task: BackgroundTask): BackgroundTask {
  completeTask(task.id, { content: "notes.txt: remember to review the build", isError: false });
  return endedTask(task);
}

export function stopHelper(task: BackgroundTask): BackgroundTask {
  stopTaskForUser(task);
  return endedTask(task);
}

export function failHelper(task: BackgroundTask): BackgroundTask {
  completeTask(task.id, { content: "the file could not be read", isError: true });
  return endedTask(task);
}

function endedTask(task: BackgroundTask): BackgroundTask {
  const ended = getTask(task.id);
  if (ended === undefined) throw new Error("task evicted");
  return ended;
}

/** The notification the session's model takes in when the helper ends. */
export function notificationOf(taskId: string): string {
  const item = emitQueue
    .peek()
    .find(
      (candidate) =>
        candidate.payload.kind === "task_notification_xml" &&
        candidate.payload.text.includes(`<task-id>${taskId}</task-id>`),
    );
  if (item?.payload.kind !== "task_notification_xml") throw new Error("no notification");
  return item.payload.text;
}

/** Two lines the voice and the user exchanged without the session, as the call writes them. */
export function exchangedAlone(): TranscriptEntry[] {
  return [
    { id: "voice_said_1", kind: "system", text: ASKED_ALONE, spokenBy: "user" },
    { id: "voice_said_2", kind: "system", text: ANSWERED_ALONE, spokenBy: "model" },
  ];
}

/** The spoken request's turn as the live session writes it, up to the line that ends it. */
export function liveRequestTurn(): TranscriptEntry[] {
  return [
    { id: "u_1", kind: "user", text: REQUEST, spokenBy: "user" },
    { id: "th_1", kind: "thinking", text: REASONING },
    { id: "a_1", kind: "assistant", text: ACKNOWLEDGEMENT },
    {
      id: `r_${HELPER_CALL}`,
      kind: "tool",
      title: "Agent",
      input: JSON.stringify(HELPER_ARGS),
      text: LAUNCH_RESULT,
      isError: false,
    },
    {
      id: "turn_done_1",
      kind: "compact_done",
      text: "Floated for 5s",
      muted: true,
      endsTurn: true,
    },
  ];
}

/**
 * The turn that takes the helper's outcome in, as the live session writes it: the notice,
 * the answer in the chunks the stream commits, and the line that ends the turn.
 */
export function liveOutcomeTurn(task: BackgroundTask): TranscriptEntry[] {
  return [
    { id: "n_1", kind: "task_notice", text: JSON.stringify(backgroundTaskNoticeData(task)) },
    { id: "th_2", kind: "thinking", text: "The helper read the file." },
    { id: "a_2_sc0", kind: "assistant", text: `${RESULT_SAID}\n\n` },
    { id: "a_2", kind: "assistant", text: RESULT_WRITTEN, continuation: true },
    {
      id: "turn_done_2",
      kind: "compact_done",
      text: "Floated for 15s",
      muted: true,
      endsTurn: true,
    },
  ];
}

/** The records a session holds for the spoken request, its helper and the answer. */
export function exchangeRecords(notification: string): SessionRecord[] {
  return [
    { type: "user_message", ts: TS, uuid: "u-1", content: REQUEST, fromVoice: true },
    { type: "assistant_message", ts: TS, content: ACKNOWLEDGEMENT, thinking: REASONING },
    { type: "tool_call", ts: TS, call_id: HELPER_CALL, tool_name: "Agent", args: HELPER_ARGS },
    { type: "tool_result", ts: TS, call_id: HELPER_CALL, result: LAUNCH_RESULT, is_error: false },
    { type: "turn_completion", ts: TS, durationMs: 5_000 },
    {
      type: "attachment",
      ts: TS,
      attachment: {
        type: "queued_command",
        prompt: notification,
        commandMode: "task-notification",
        isMeta: true,
      },
    },
    {
      type: "assistant_message",
      ts: TS,
      content: RESULT,
      thinking: "The helper read the file.",
    },
    { type: "turn_completion", ts: TS, durationMs: 15_000 },
  ] as SessionRecord[];
}

export function rendered(
  entries: readonly TranscriptEntry[],
  width: number,
  presentation: TranscriptPresentation = "compact",
): string[] {
  return renderSettledEntries(width, mapTranscriptEntries(entries), presentation).map((row) =>
    stripAnsi(row).trimEnd(),
  );
}
