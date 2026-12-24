import { buildMonitorEventNotification } from "@/engine/background/tasks/notification.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { ShellWatch } from "@/engine/tools/builtins/background.ts";
import { formatDurationCompact } from "@/kernel/std/text/format.ts";
import { createMonitorEventStream } from "./events.ts";

export interface MonitorWatchInput {
  taskId: string;
  description: string;
  /** When the watch expires; the caller has already capped it. */
  timeoutMs: number;
  ownerId?: string | undefined;
  sessionId?: string | undefined;
  /** Stops the source without a notice of its own; false when it had already ended. */
  stopSource: () => boolean;
  /** The file holding what the source wrote to stderr, when it wrote any; it is named when the watch expires silent. */
  stderrFile: () => string | undefined;
}

/** One event as the screen shows it, once the queue item named by `replayKey` reaches the model. */
export interface MonitorEventRow {
  replayKey: string;
  text: string;
  sessionId?: string | undefined;
  ownerId?: string | undefined;
}

type MonitorEventRowListener = (row: MonitorEventRow) => void;

const rowListeners = new Set<MonitorEventRowListener>();
let eventSequence = 0;

/** Called for each event a monitor delivers; the screen shows it when the model reads it. */
export function subscribeMonitorEventRows(listener: MonitorEventRowListener): () => void {
  rowListeners.add(listener);
  return () => {
    rowListeners.delete(listener);
  };
}

export interface MonitorWatch extends ShellWatch {
  /** Delivers a notice about the watch itself, as an event of the monitor. */
  notify(notice: string): void;
}

function eventCount(count: number): string {
  return `${count} ${count === 1 ? "event" : "events"}`;
}

/** The one notice a monitor gives when its time runs out. */
export function expiryNotice(input: {
  timeoutMs: number;
  delivered: number;
  stderrFile: string | undefined;
}): string {
  const duration = formatDurationCompact(input.timeoutMs);
  const stderrNote =
    input.stderrFile === undefined
      ? ""
      : `Its command wrote to stderr, which isn't delivered as events and may mean it failed: see \`${input.stderrFile}\`. `;
  if (input.delivered === 0) {
    return `[Monitor expired after ${duration} with no events delivered. ${stderrNote}Re-arm it if you still need the watch — and widen the filter if silence was unexpected.]`;
  }
  return `[Monitor expired after ${duration} with ${eventCount(input.delivered)} delivered. Re-arm it if you still need the watch.]`;
}

// The screen row names the event's first line and the watch it came from.
function eventRow(description: string, event: string): string {
  const firstLine = event.split("\n", 1)[0] ?? event;
  return `Monitor event: ${firstLine} · ${description}`;
}

/**
 * The live side of one monitor: each event goes to whoever started it, as a
 * notification that wakes them, and the watch expires at its deadline with
 * one notice and a silent stop of its source.
 */
export function startMonitorWatch(input: MonitorWatchInput): MonitorWatch {
  const deliver = (event: string): void => {
    eventSequence += 1;
    const replayKey = `monitor:${input.taskId}:${eventSequence}`;
    emitQueue.emitForCompletion({
      class: "deferred_output",
      ownerId: input.ownerId,
      sessionId: input.sessionId,
      isSubagentOwned: input.ownerId !== undefined,
      payload: {
        kind: "task_notification_xml",
        text: buildMonitorEventNotification({
          taskId: input.taskId,
          description: input.description,
          event,
        }),
        summary: eventRow(input.description, event),
      },
      replayKey,
    });
    const row: MonitorEventRow = {
      replayKey,
      text: eventRow(input.description, event),
      sessionId: input.sessionId,
      ownerId: input.ownerId,
    };
    for (const listener of rowListeners) listener(row);
  };
  const events = createMonitorEventStream({ deliver, stopSource: input.stopSource });

  const expiry = setTimeout(() => {
    events.flush();
    if (events.isClosed()) return;
    const delivered = events.deliveredCount();
    deliver(
      expiryNotice({
        timeoutMs: input.timeoutMs,
        delivered,
        stderrFile: delivered === 0 ? input.stderrFile() : undefined,
      }),
    );
    events.close();
    input.stopSource();
  }, input.timeoutMs);
  // An unref'd timer never fires on Windows while nothing else holds the loop.
  if (process.platform !== "win32") expiry.unref();

  return {
    accept: events.accept,
    notify: deliver,
    finish(): string | undefined {
      clearTimeout(expiry);
      return events.finish();
    },
    stop(): void {
      clearTimeout(expiry);
      events.close();
    },
  };
}
