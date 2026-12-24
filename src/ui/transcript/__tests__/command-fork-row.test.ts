import { afterEach, describe, expect, it } from "bun:test";
import {
  commandForkLaunchMarker,
  commandForkLaunchText,
  skillForkLaunchResult,
} from "@/engine/background/subagents/command-fork-launch.ts";
import {
  type BackgroundTask,
  clear as clearTasks,
  completeTask,
  get as getTask,
  startTask,
  stopTaskForUser,
} from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import { nowIso } from "@/engine/session/record/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { backgroundTaskNoticeData } from "@/ui/app/dispatch/string-view-background-completions.ts";
import { renderSettledEntries } from "@/ui/transcript/entry-lines.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";

const WIDTH = 100;
const ANSWER = "Consolidated three memories:\n\n- merged the build notes\n- pruned a stale path";

afterEach(() => {
  clearTasks();
  emitQueue._resetForTests();
});

function startCommandFork(commandName: string): BackgroundTask {
  return startTask({
    parentToolCallId: `command-fork:${commandName}`,
    agentName: commandName,
    agentId: commandName,
    commandName,
    description: `/${commandName}`,
    isBackgrounded: true,
    lifecycleMode: "detached",
  });
}

function notificationOf(taskId: string): string {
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

/** The completion row the live session appends once the model takes the notification. */
function liveRow(task: BackgroundTask): TranscriptEntry {
  return {
    id: "n_live",
    kind: "task_notice",
    text: JSON.stringify(backgroundTaskNoticeData(task)),
  };
}

/** The records a session holds for the command: its launch, then the delivered notification. */
function sessionRecords(task: BackgroundTask, notification: string): SessionRecord[] {
  const ts = nowIso();
  const name = task.commandName ?? "";
  return [
    {
      type: "user_message",
      ts,
      isMeta: true,
      content: `<command-name>/${name}</command-name>\n<command-message>${name}</command-message>\n<command-args></command-args>`,
    },
    {
      type: "user_message",
      ts,
      isMeta: true,
      content: `<local-command-stdout>${commandForkLaunchText({ agentId: task.id, name })}</local-command-stdout>`,
    },
    {
      type: "user_message",
      ts,
      isMeta: true,
      modelOnly: true,
      content: commandForkLaunchMarker({ agentId: task.id, name, description: `/${name}` }),
    },
    {
      type: "attachment",
      ts,
      attachment: {
        type: "queued_command",
        prompt: notification,
        commandMode: "task-notification",
        isMeta: true,
      },
    },
  ];
}

function rendered(entries: readonly TranscriptEntry[]): string[] {
  return renderSettledEntries(WIDTH, mapTranscriptEntries(entries), "compact").map(stripAnsi);
}

function occurrences(rows: readonly string[], needle: string): number {
  return rows.join("\n").split(needle).length - 1;
}

describe("a slash command's background fork completion row", () => {
  it("carries the fork's answer once, under the line that says it finished", () => {
    const task = startCommandFork("dream");
    completeTask(task.id, { content: ANSWER, isError: false });
    const finished = getTask(task.id);
    if (finished === undefined) throw new Error("task evicted");

    const rows = rendered([liveRow(finished)]);

    expect(rows.find((row) => row.length > 0)).toContain('Agent "/dream" finished');
    expect(occurrences(rows, "Consolidated three memories:")).toBe(1);
    expect(occurrences(rows, "merged the build notes")).toBe(1);
  });

  it("reads the same after a resume as it did live", () => {
    const task = startCommandFork("dream");
    completeTask(task.id, { content: ANSWER, isError: false });
    const finished = getTask(task.id);
    if (finished === undefined) throw new Error("task evicted");
    const notification = notificationOf(task.id);

    const replayed = sessionRecordsToTranscript(sessionRecords(finished, notification));

    expect(replayed.map((entry) => entry.kind)).toEqual(["user", "task_notice"]);
    expect(replayed[0]?.text).toBe("/dream");
    expect(rendered(replayed.slice(1))).toEqual(rendered([liveRow(finished)]));
    expect(occurrences(rendered(replayed), "Consolidated three memories:")).toBe(1);
  });

  it("names a report-writing command's tally and report instead of its whole output", () => {
    const task = startCommandFork("pr-review");
    completeTask(task.id, {
      content: "Review done.\n0 critical · 1 high · 2 medium · 0 low\nReport: /tmp/reports/pr.md",
      isError: false,
    });
    const finished = getTask(task.id);
    if (finished === undefined) throw new Error("task evicted");

    const rows = rendered([liveRow(finished)]);

    expect(rows.join("\n")).toContain(
      "Done · pr-review · 0 critical · 1 high · 2 medium · 0 low · Report: /tmp/reports/pr.md",
    );
    expect(occurrences(rows, "Review done.")).toBe(0);
  });

  it("a stopped fork shows the stop and no answer, live and after a resume", () => {
    const task = startCommandFork("dream");
    stopTaskForUser(task);
    const stopped = getTask(task.id);
    if (stopped === undefined) throw new Error("task evicted");
    const notification = notificationOf(task.id);

    const live = rendered([liveRow(stopped)]);
    const replayed = rendered(sessionRecordsToTranscript(sessionRecords(stopped, notification)));

    expect(live.join("\n")).toContain('Agent "/dream" was stopped');
    expect(live.filter((row) => row.length > 0)).toHaveLength(1);
    expect(replayed.join("\n")).toContain('Agent "/dream" was stopped');
  });

  it("a fork the model started with the Skill tool replays its answer too", () => {
    const task = startCommandFork("dream");
    completeTask(task.id, { content: ANSWER, isError: false });
    const finished = getTask(task.id);
    if (finished === undefined) throw new Error("task evicted");
    const notification = notificationOf(task.id);
    const ts = nowIso();
    const launch = { agentId: task.id, name: "dream", description: "/dream" };

    const replayed = sessionRecordsToTranscript([
      { type: "user_message", ts, content: "consolidate your memories" },
      {
        type: "tool_call",
        ts,
        call_id: "call-skill",
        tool_name: "Skill",
        args: { skill: "dream" },
      },
      {
        type: "tool_result",
        ts,
        call_id: "call-skill",
        result: skillForkLaunchResult(launch),
        is_error: false,
      },
      ...sessionRecords(finished, notification).slice(3),
    ] as SessionRecord[]);
    const rows = rendered(replayed);

    expect(rows.join("\n")).toContain(`Running in the background · agent ${task.id}`);
    expect(rows.join("\n")).not.toContain("command-fork-launch");
    expect(occurrences(rows, 'Agent "/dream" finished')).toBe(1);
    expect(occurrences(rows, "Consolidated three memories:")).toBe(1);
  });

  it("leaves an ordinary background agent's completion row as it was", () => {
    const task = startTask({
      parentToolCallId: "call-agent",
      agentName: "general-purpose",
      description: "survey the repo",
      isBackgrounded: true,
      lifecycleMode: "detached",
    });
    completeTask(task.id, { content: ANSWER, isError: false });
    const finished = getTask(task.id);
    if (finished === undefined) throw new Error("task evicted");

    const rows = rendered([liveRow(finished)]).filter((row) => row.length > 0);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain('Agent "survey the repo" finished');
  });
});
