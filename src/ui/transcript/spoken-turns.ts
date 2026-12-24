import type { TaskNotificationStatus } from "@/engine/background/tasks/notification.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type { SettledEntry, SpokenTaskState } from "@/ui/transcript/settled-entry.ts";
import type { ToolEntryData } from "@/ui/transcript/string-view-tool.ts";
import { parseTaskNotice } from "@/ui/transcript/task-notice-data.ts";

const HELPER_TOOL = "Agent";
const UNTITLED_TASK = "Background task";

/**
 * How an entry of a spoken conversation reads. `said` is a line said aloud; `written` is
 * the rest of a model line begun in an earlier entry, `folded` once an earlier entry of
 * that line already shows the fold; `detail` shows only in an expanded reading; `task`
 * is the call that started a helper, which the compact reading shows as one row.
 */
type SpokenPart =
  | { readonly role: "said"; readonly speaker: "user" | "model" }
  | { readonly role: "written"; readonly folded: boolean }
  | { readonly role: "detail" }
  | { readonly role: "task"; readonly callId: string };

/** Where the conversation stands after its last entry, for the text still streaming. */
export interface SpokenTail {
  /** A spoken turn holds the session. */
  readonly open: boolean;
  /** The model line it is writing already shows the fold of its written part. */
  readonly folded: boolean;
  /** The turn already started a helper: what the model writes after that is not said. */
  readonly helperStarted: boolean;
}

export interface SpokenTurns {
  partOf(entry: TranscriptEntry): SpokenPart | undefined;
  readonly tail: SpokenTail;
  /** How each helper a spoken request started ended, by the call that started it. */
  readonly outcomes: ReadonlyMap<string, TaskNotificationStatus>;
}

const DETAIL: SpokenPart = { role: "detail" };
const NO_SPOKEN_TURNS: SpokenTurns = {
  partOf: () => undefined,
  tail: { open: false, folded: false, helperStarted: false },
  outcomes: new Map(),
};

type TurnHolder = "none" | "typed" | "spoken";

/**
 * The one reading of which entries belong to a spoken conversation. A spoken turn opens with
 * a request the voice handed over, or with the outcome of a helper such a request started
 * when no other turn holds the session; it closes with the line that ends the turn, or with
 * words the user typed. Inside it the model's text is said aloud, its reasoning and its calls
 * are detail, and each helper it starts is one row. A helper taken in by a typed turn reads
 * with that turn, and once the call ends its helpers go on as any others. Lines the voice and
 * the user exchanged by themselves are said aloud wherever they stand.
 */
export function readSpokenTurns(entries: readonly TranscriptEntry[]): SpokenTurns {
  if (!entries.some((entry) => entry.spokenBy !== undefined)) return NO_SPOKEN_TURNS;
  const parts = new Map<TranscriptEntry, SpokenPart>();
  const outcomes = new Map<string, TaskNotificationStatus>();
  const helpers = new Set<string>();
  let holder: TurnHolder = "none";
  let folded = false;
  // The user hears one sentence and then the helper's outcome. A line the model writes
  // between starting a helper and the end of that turn is neither, so it reads as detail.
  let helperStarted = false;
  for (const entry of entries) {
    if (entry.spokenBy !== undefined) {
      parts.set(entry, { role: "said", speaker: entry.spokenBy });
      if (entry.kind === "user") {
        holder = "spoken";
        helperStarted = false;
      }
      continue;
    }
    if (entry.kind === "user" || entry.kind === "bash_input") {
      holder = "typed";
      continue;
    }
    if (entry.kind === "voice_chat") {
      helpers.clear();
      continue;
    }
    const outcome = helperOutcome(entry, helpers);
    if (outcome !== null) {
      outcomes.set(outcome.callId, outcome.status);
      if (holder === "typed") continue;
      holder = "spoken";
      helperStarted = false;
      parts.set(entry, DETAIL);
      continue;
    }
    if (holder !== "spoken") {
      if (entry.endsTurn === true) holder = "none";
      continue;
    }
    if (entry.endsTurn === true) {
      holder = "none";
      helperStarted = false;
      parts.set(entry, DETAIL);
    } else if (entry.kind === "thinking" || (entry.kind === "assistant" && helperStarted)) {
      parts.set(entry, DETAIL);
    } else if (entry.kind === "assistant" && entry.continuation === true) {
      parts.set(entry, { role: "written", folded });
      folded = folded || entry.text.trim().length > 0;
    } else if (entry.kind === "assistant") {
      parts.set(entry, { role: "said", speaker: "model" });
      folded = splitSpokenText(entry.text).written.length > 0;
    } else if (entry.kind === "tool" && entry.title === HELPER_TOOL) {
      const callId = toolCallId(entry.id);
      helpers.add(callId);
      helperStarted = true;
      parts.set(entry, { role: "task", callId });
    } else if (entry.kind === "tool") {
      parts.set(entry, DETAIL);
    }
  }
  return {
    partOf: (entry) => parts.get(entry),
    tail: { open: holder === "spoken", folded, helperStarted },
    outcomes,
  };
}

interface SpokenHelpers {
  readonly outcomes: SpokenTurns["outcomes"];
  isRunning(callId: string): boolean;
  readonly waiting: ReadonlySet<string>;
}

/**
 * The entries a spoken part shows as. `projected` is what the entry shows as anywhere else;
 * detail keeps it for the expanded readings, and a helper's call keeps it there too while
 * the compact reading shows the helper's one row after it, so the row joins the document
 * no earlier than the call does.
 */
export function spokenEntries(
  entry: TranscriptEntry,
  part: SpokenPart,
  projected: readonly SettledEntry[],
  helpers: SpokenHelpers,
): SettledEntry[] {
  switch (part.role) {
    case "said":
      return [saidEntry(part.speaker, entry.text)];
    case "written":
      return [writtenEntry(entry.text, part.folded)];
    case "detail":
      return projected.map(expandedOnly);
    case "task":
      return projected.flatMap((shown) => taskEntries(shown, part.callId, helpers));
  }
}

/** The text still streaming, as a spoken turn shows it: said aloud, its reasoning detail. */
export function spokenLiveEntries(
  tail: SpokenTail,
  entries: readonly SettledEntry[],
): SettledEntry[] {
  if (!tail.open) return [...entries];
  return entries.map((entry) => {
    if (entry.kind === "thinking") return expandedOnly(entry);
    if (entry.kind !== "assistant") return entry;
    if (tail.helperStarted) return expandedOnly(entry);
    return entry.continuation === true
      ? writtenEntry(entry.text, tail.folded)
      : saidEntry("model", entry.text);
  });
}

/**
 * A model line as it is said: its first line, and the rest, which came in writing. The
 * session's model says one line to a spoken request; anything after it is the written answer.
 */
export function splitSpokenText(text: string): { said: string; written: string } {
  const content = text.replace(/\r\n/g, "\n").trim();
  const lineEnd = content.indexOf("\n");
  if (lineEnd === -1) return { said: content, written: "" };
  return { said: content.slice(0, lineEnd).trim(), written: content.slice(lineEnd + 1).trim() };
}

function saidEntry(speaker: "user" | "model", text: string): SettledEntry {
  if (speaker === "user") return { kind: "spoken", speaker, said: text.trim(), written: "" };
  return { kind: "spoken", speaker, ...splitSpokenText(text) };
}

function writtenEntry(text: string, folded: boolean): SettledEntry {
  return {
    kind: "spoken",
    speaker: "model",
    said: "",
    written: text.trim(),
    ...(folded ? { shownIn: "expanded" as const } : {}),
  };
}

function expandedOnly(entry: SettledEntry): SettledEntry {
  return { ...entry, shownIn: "expanded" };
}

function taskEntries(shown: SettledEntry, callId: string, helpers: SpokenHelpers): SettledEntry[] {
  if (shown.kind !== "tool") return [expandedOnly(shown)];
  const outcome = helpers.outcomes.get(callId);
  const state = outcome === undefined ? callState(shown.data) : OUTCOME_STATES[outcome];
  // Keep the pair live from launch, before the first prompt. A replayed launch
  // with no active task must not hold the rest of the document back.
  const live = state === "running" && helpers.isRunning(callId);
  const data = live ? { ...shown.data, taskRunning: true } : shown.data;
  return [
    { ...shown, data, shownIn: "expanded" },
    {
      kind: "spoken_task",
      title: taskTitle(data.args),
      state: live && helpers.waiting.has(callId) ? "needs you" : state,
      shownIn: "compact",
    },
  ];
}

const OUTCOME_STATES: Record<TaskNotificationStatus, SpokenTaskState> = {
  completed: "done",
  failed: "failed",
  killed: "stopped",
};

/** Where a helper stands before any outcome names it: what its own call says. */
function callState(data: ToolEntryData): SpokenTaskState {
  if (data.status === "running" || data.isBackgrounded === true) return "running";
  switch (data.completionChip?.kind) {
    case "backgrounded":
    case "running":
      return "running";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
    case "completed":
      return "done";
  }
  return data.status === "error" ? "failed" : "done";
}

function taskTitle(args: unknown): string {
  if (!isRecord(args)) return UNTITLED_TASK;
  const description = typeof args.description === "string" ? args.description.trim() : "";
  if (description.length > 0) return description;
  const agentType = typeof args.subagent_type === "string" ? args.subagent_type.trim() : "";
  return agentType.length > 0 ? agentType : UNTITLED_TASK;
}

function helperOutcome(
  entry: TranscriptEntry,
  helpers: ReadonlySet<string>,
): { callId: string; status: TaskNotificationStatus } | null {
  if (entry.kind !== "task_notice" || helpers.size === 0) return null;
  const notice = parseTaskNotice(entry.text);
  const callId = notice?.toolUseId;
  if (notice === null || callId === undefined || !helpers.has(callId)) return null;
  return { callId, status: notice.status };
}

function toolCallId(entryId: string): string {
  return entryId.replace(/^[a-z]+_/, "");
}
