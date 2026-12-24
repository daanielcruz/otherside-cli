import { z } from "zod";

const update = z.looseObject({
  op: z.string(),
  command_id: z.string().min(1).max(200),
  input_video_capture_ntp_ms: z.number().optional(),
  command: z.unknown().optional(),
});
const commandsEvent = z.looseObject({
  type: z.literal("computer.commands"),
  batch_seq: z.number().optional(),
  updates: z.array(update),
});
const errorEvent = z.looseObject({
  type: z.literal("error"),
  error: z.looseObject({
    code: z.string().nullish(),
    message: z.string().nullish(),
  }),
});
const acceptedEvent = z.looseObject({
  type: z.literal("input.accepted"),
  client_event_id: z.string().optional(),
});
const stateBody = z.looseObject({
  update_id: z.string().min(1).max(200),
  base_revision: z.int().nonnegative(),
  upsert_tasks: z.array(z.looseObject({ id: z.int().positive(), state: z.string() })).optional(),
  delete_task_ids: z.array(z.int().positive()).optional(),
});
const stateEvent = z.looseObject({ type: z.literal("memory.update"), update: stateBody });
const MAX_STATE_PARTS = 256;
// A large state update arrives as ordered base64 parts of the same body.
const statePartEvent = z.looseObject({
  type: z.literal("memory.update"),
  chunk: z.looseObject({
    update_id: z.string().min(1).max(200),
    index: z.int().nonnegative(),
    count: z.int().positive().max(MAX_STATE_PARTS),
    data: z.base64().min(1),
  }),
});
const anyEvent = z.looseObject({ type: z.string() });

/** A task in any other state still expects commands. */
const CLOSED_TASK_STATE = "done";

/** A command the service asked for, once its fields are complete; its body is validated where it runs. */
export interface ReadyCommand {
  id: string;
  /** NTP milliseconds of the video frame the command was decided on; 0 when the service had none. */
  frameNtpMs: number;
  command: unknown;
}

/** One revision of the service's task state: which tasks it leaves open or closed. */
export interface StateUpdate {
  id: string;
  /** The state revision once this update is applied. */
  revision: number;
  opened: number[];
  closed: number[];
}

/** One part of a state update too large for a single event. */
export interface StatePart {
  id: string;
  index: number;
  count: number;
  data: string;
}

function stateUpdate(body: z.infer<typeof stateBody>): StateUpdate {
  const { update_id, base_revision, upsert_tasks = [], delete_task_ids = [] } = body;
  const isClosed = (task: { state: string }) => task.state === CLOSED_TASK_STATE;
  return {
    id: update_id,
    revision: base_revision + 1,
    opened: upsert_tasks.filter((task) => !isClosed(task)).map(({ id }) => id),
    closed: [...upsert_tasks.filter(isClosed).map(({ id }) => id), ...delete_task_ids],
  };
}

/**
 * Joins the parts of large state updates. A part out of order, or of another update, drops
 * what was collected: an update is confirmed whole or not at all.
 */
export function createStateAssembler() {
  let collecting: { id: string; count: number; parts: string[] } | undefined;
  return (part: StatePart): StateUpdate | null => {
    if (part.index === 0) collecting = { id: part.id, count: part.count, parts: [] };
    if (
      !collecting ||
      collecting.id !== part.id ||
      collecting.count !== part.count ||
      collecting.parts.length !== part.index ||
      part.index >= part.count
    ) {
      collecting = undefined;
      return null;
    }
    collecting.parts.push(part.data);
    if (collecting.parts.length < collecting.count) return null;
    const bytes = Buffer.concat(collecting.parts.map((data) => Buffer.from(data, "base64")));
    collecting = undefined;
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8"));
    } catch {
      return null;
    }
    const body = stateBody.safeParse(value);
    return body.success && body.data.update_id === part.id ? stateUpdate(body.data) : null;
  };
}

export type RealtimeEvent =
  | { kind: "commands"; ready: ReadyCommand[] }
  | { kind: "accepted"; inputId: string | undefined }
  | { kind: "state"; update: StateUpdate }
  | { kind: "state_part"; part: StatePart }
  | { kind: "error"; code: string; message: string }
  | { kind: "other"; type: string };

/** One data channel message from the service, or null when it is not a JSON event. */
export function parseRealtimeEvent(text: string): RealtimeEvent | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  const commands = commandsEvent.safeParse(value);
  if (commands.success) {
    const ready = commands.data.updates
      .filter(({ op }) => op === "ready")
      .map((update) => ({
        id: update.command_id,
        frameNtpMs: update.input_video_capture_ntp_ms ?? 0,
        command: update.command,
      }));
    return { kind: "commands", ready };
  }
  const failure = errorEvent.safeParse(value);
  if (failure.success) {
    const { code, message } = failure.data.error;
    return { kind: "error", code: code ?? "", message: message ?? "" };
  }
  const accepted = acceptedEvent.safeParse(value);
  if (accepted.success) return { kind: "accepted", inputId: accepted.data.client_event_id };
  const state = stateEvent.safeParse(value);
  if (state.success) return { kind: "state", update: stateUpdate(state.data.update) };
  const part = statePartEvent.safeParse(value);
  if (part.success) {
    const { update_id, index, count, data } = part.data.chunk;
    return { kind: "state_part", part: { id: update_id, index, count, data } };
  }
  const other = anyEvent.safeParse(value);
  return other.success ? { kind: "other", type: other.data.type } : null;
}

export type CommandFailureCode =
  | "stale_context"
  | "invalid_command"
  | "no_more_detail"
  | "user_input";

export type CommandOutcome =
  | { status: "succeeded" }
  | { status: "failed" | "skipped" | "interrupted"; code: CommandFailureCode };

function eventId(): string {
  return crypto.randomUUID().toUpperCase();
}

/** The typed request that starts or steers the task. */
export function typedInputEvent(text: string, id = eventId()): string {
  return JSON.stringify({
    text,
    source: "typed",
    submission_id: id,
    type: "input.text.append",
    event_id: id,
  });
}

/**
 * Confirms a state update. The service sends the next one only after the previous is
 * confirmed, and a request that needs to record state waits on it.
 */
export function stateAppliedEvent(
  { id, revision }: StateUpdate,
  eventIdentity = eventId(),
): string {
  return JSON.stringify({
    type: "memory.updated",
    event_id: eventIdentity,
    update_id: id,
    outcome: "committed",
    revision,
  });
}

/** One command's result; `seconds` is the client monotonic clock when it finished. */
export function commandResultEvent(
  commandId: string,
  outcome: CommandOutcome,
  seconds: number,
  id = eventId(),
): string {
  const result =
    outcome.status === "succeeded"
      ? { command_id: commandId, status: outcome.status, timestamp: seconds }
      : { command_id: commandId, status: outcome.status, code: outcome.code };
  return JSON.stringify({ results: [result], type: "computer.command.results", event_id: id });
}
