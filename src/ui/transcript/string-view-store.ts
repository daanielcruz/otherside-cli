import {
  agentTaskRoute,
  type BackgroundTask,
  list as listBackgroundTasks,
} from "@/engine/background/tasks/background.ts";
import { agentRouteFields } from "@/engine/session/record/transcript-update.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { SHELLS } from "@/engine/tools/builtins/background.ts";
import { formatBashLiveProgress } from "@/engine/tools/builtins/foreground.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import { appStore } from "@/store/app-store/index.ts";
import { readPermissionQueueSlice } from "@/store/subscribers/permission-queue.ts";
import type { AgentChipDescriptor } from "@/ui/transcript/agent-chip-data.ts";
import type { SettledEntry } from "@/ui/transcript/settled-entry.ts";
import { readSpokenTurns, spokenEntries } from "@/ui/transcript/spoken-turns.ts";
import type { ToolEntryData, ToolNestedEntry } from "@/ui/transcript/string-view-tool.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";
import { payloadFromMeta } from "@/ui/transcript/tool-render/payload.ts";
import { prepareBashPayload } from "@/ui/transcript/tool-render/shell-output.ts";
import type { ToolPayload } from "@/ui/transcript/tool-render/types.ts";

const BASH_INPUT_NO_OUTPUT_TEXT = "(Bash completed with no output)";

/**
 * Copies a finished agent's final data onto its transcript entry, once. A settled
 * row must render from the entry alone: the task record ages out of the store,
 * and a settled line whose projection still reads it would change on eviction —
 * reflowing the whole document, which past the viewport strands ghost copies.
 * Idempotent: entries already carrying the data come back by reference.
 */
export function freezeAgentTaskProjection(
  entries: readonly TranscriptEntry[],
): readonly TranscriptEntry[] {
  const finished = new Map(
    listBackgroundTasks()
      .filter((task) => task.kind === "agent" && task.status !== "running")
      .map((task) => [task.parentToolCallId, task]),
  );
  if (finished.size === 0) return entries;
  let changed = false;
  const next = entries.map((entry) => {
    if (entry.kind !== "tool") return entry;
    const task = finished.get(toolCallId(entry.id));
    if (task === undefined) return entry;
    let frozen = entry;
    if (!entry.agentRoute && entry.agentProvider === undefined) {
      const run = agentTaskRoute(task);
      if (run) frozen = { ...frozen, ...agentRouteFields(run) };
    }
    // A row that listed the agent's calls while it ran keeps them whole; the task's
    // own record of them is a summary, and stands in only for a row that had none.
    if ((frozen.nested?.length ?? 0) === 0 && task.actions.length > 0) {
      frozen = { ...frozen, nested: nestedEntriesFromTask(task) };
    }
    if (frozen.inputTokens === undefined && task.inputTokens > 0) {
      frozen = { ...frozen, inputTokens: task.inputTokens };
    }
    if (frozen.outputTokens === undefined && task.outputTokens > 0) {
      frozen = { ...frozen, outputTokens: task.outputTokens };
    }
    if (frozen.completedAt === undefined && task.endedAt !== undefined) {
      frozen = { ...frozen, completedAt: task.endedAt };
    }
    // startedAt doubles as the running-elapsed anchor, so only a resolved row
    // (r_) may carry it; a backgrounded row would start ticking as running.
    if (frozen.startedAt === undefined && entry.id.startsWith("r_")) {
      frozen = { ...frozen, startedAt: task.startedAt };
    }
    if (frozen !== entry) changed = true;
    return frozen;
  });
  return changed ? next : entries;
}

// A `!` command still running in the foreground: its row has no result yet and
// reads its elapsed time from the clock.
function isRunningBashInput(entry: TranscriptEntry): boolean {
  return (
    entry.kind === "bash_input" && entry.resultMeta === undefined && entry.startedAt !== undefined
  );
}

function bashInputSettledEntry(entry: TranscriptEntry): SettledEntry {
  if (isRunningBashInput(entry)) {
    return {
      kind: "bash_input",
      text: entry.text,
      payload: entry.liveOutput ? { kind: "progress", text: entry.liveOutput } : null,
      status: "running",
      elapsedMs: Math.max(0, Date.now() - (entry.startedAt ?? Date.now())),
    };
  }
  const payload = entry.resultMeta ? bashInputPayload(entry.resultMeta) : null;
  const status =
    entry.resultMeta?.kind === "bash" && (entry.resultMeta.exit_code ?? 0) !== 0 ? "error" : "ok";
  return { kind: "bash_input", text: entry.text, payload, status };
}

// A `!` command that printed nothing shows that as its output, never as Done.
function bashInputPayload(meta: ToolResultMeta): ToolPayload | null {
  const payload = payloadFromMeta(meta);
  if (payload?.kind !== "bash") return payload;
  const { isNoOutput, isDoneLabel } = prepareBashPayload(payload);
  if (!isNoOutput && !isDoneLabel) return payload;
  return { ...payload, stdout: BASH_INPUT_NO_OUTPUT_TEXT };
}

export function mapTranscriptEntries(
  entries: readonly TranscriptEntry[],
  cache?: WeakMap<TranscriptEntry, readonly SettledEntry[]>,
): SettledEntry[] {
  // Only a running task feeds its row: the row is live then, so instability is
  // free. A finished task's data reaches the row through the freeze above —
  // never through this lookup, which eviction would silently empty.
  const allTasks = listBackgroundTasks();
  const runningAgents = allTasks.filter(
    (task) => task.kind === "agent" && task.status === "running",
  );
  const runningMainCommands = allTasks.filter(
    (task) => task.kind === "shell" && task.mainCommand === true && task.status === "running",
  );
  const agentTasks = new Map(runningAgents.map((task) => [task.parentToolCallId, task]));
  const shellTasks = new Map(runningMainCommands.map((task) => [task.parentToolCallId, task]));
  const spokenTurns = readSpokenTurns(entries);
  const helpers = {
    outcomes: spokenTurns.outcomes,
    isRunning: (callId: string) => agentTasks.has(callId),
    waiting: helpersAwaitingPermission(runningAgents),
  };
  const mapped: SettledEntry[] = [];
  for (const entry of entries) {
    const spokenPart = spokenTurns.partOf(entry);
    if (spokenPart !== undefined) {
      const projected = projectEntry(entry, agentTasks, shellTasks);
      mapped.push(...spokenEntries(entry, spokenPart, projected, helpers));
      continue;
    }
    const cacheable =
      entry.kind === "tool"
        ? entry.id.startsWith("r_") && entry.title !== "Agent" && entry.title !== "Workflow"
        : !isRunningBashInput(entry);
    const cached = cacheable ? cache?.get(entry) : undefined;
    if (cached !== undefined) {
      mapped.push(...cached);
      continue;
    }
    const projected = projectEntry(entry, agentTasks, shellTasks);
    mapped.push(...projected);
    if (cacheable) cache?.set(entry, projected);
  }
  return mapped;
}

/** A prompt names the action inside the helper, not the Agent call that launched it. */
function helpersAwaitingPermission(runningAgents: readonly BackgroundTask[]): ReadonlySet<string> {
  const waiting = new Set<string>();
  const queue = readPermissionQueueSlice(appStore.getState().engine);
  for (const { source, toolCallId, sessionId } of queue ?? []) {
    // Main-thread prompts have no agent source. Its name cannot identify siblings.
    if (!source || !toolCallId) continue;
    const owners = runningAgents.filter((task) => {
      if (sessionId && task.sessionId && sessionId !== task.sessionId) return false;
      return task.actions.some((action) => action.running && action.id === toolCallId);
    });
    const [owner] = owners;
    if (owners.length === 1 && owner) waiting.add(owner.parentToolCallId);
  }
  return waiting;
}

/** What one transcript entry shows as, outside a spoken conversation. */
function projectEntry(
  entry: TranscriptEntry,
  agentTasks: ReadonlyMap<string, BackgroundTask>,
  shellTasks: ReadonlyMap<string, BackgroundTask>,
): SettledEntry[] {
  const projected: SettledEntry[] = [];
  switch (entry.kind) {
    case "user":
      projected.push({
        kind: "user",
        text: entry.text,
        ...(entry.anchor !== undefined ? { anchor: entry.anchor } : {}),
        images: entry.images ?? [],
      });
      break;
    case "assistant":
      projected.push({
        kind: "assistant",
        text: entry.text,
        ...(entry.continuation === true ? { continuation: true } : {}),
      });
      break;
    case "thinking":
      projected.push({
        kind: "thinking",
        text: entry.text,
        ...(entry.detailOnly === true ? { detailOnly: true } : {}),
      });
      break;
    case "slash_error":
    case "command_output":
    case "quota_gutter":
    case "compact_done":
      projected.push({ kind: entry.kind, text: entry.text });
      break;
    case "retry":
      projected.push({
        kind: "retry",
        text: entry.text,
        ...(entry.input !== undefined ? { input: entry.input } : {}),
      });
      break;
    case "ask_answer":
      projected.push({
        kind: "ask_answer",
        text: entry.text,
        ...(entry.askPayload !== undefined ? { payload: entry.askPayload } : {}),
      });
      break;
    case "system":
      projected.push({
        kind: "system",
        text: entry.text,
        isError: entry.isError === true,
        ...(entry.level !== undefined ? { level: entry.level } : {}),
      });
      break;
    case "task_notice":
      projected.push({ kind: "task_notice", text: entry.text, isError: entry.isError === true });
      break;
    case "agent_message":
      if (entry.agentMessage !== undefined) {
        projected.push({
          kind: "agent_message",
          message: { addressing: entry.agentMessage, body: entry.text },
        });
      }
      break;
    case "instructions_loaded":
      projected.push({ kind: "instructions_loaded", displayPath: entry.text });
      break;
    case "voice_line":
      projected.push({ kind: "voice_line", speaker: entry.title ?? "Voice", text: entry.text });
      break;
    case "voice_chat":
      if (entry.voiceChat !== undefined) {
        for (const line of entry.voiceChat.lines) {
          if (line.speaker === "work") continue;
          const text = line.text.trim();
          if (text.length === 0) continue;
          projected.push({
            kind: "voice_line",
            speaker: line.speaker === "user" ? "User" : entry.voiceChat.provider,
            text,
          });
        }
      }
      break;
    case "goal_status":
      if (entry.goalVerdict !== undefined) {
        projected.push({ kind: "goal_status", verdict: entry.goalVerdict });
      }
      break;
    case "api_error":
      projected.push({ kind: "api_error", text: entry.text });
      break;
    case "bash_input":
      projected.push(bashInputSettledEntry(entry));
      break;
    case "skill":
      projected.push({
        kind: "skill",
        text: entry.text,
        ...(entry.skillName !== undefined ? { skillName: entry.skillName } : {}),
        isError: entry.isError === true,
        progress: entry.progress ?? [],
        isActive: entry.isActive === true,
      });
      break;
    case "compaction":
      projected.push({
        kind: "compaction",
        text: entry.text,
        isError: entry.isError === true,
        filesRead: entry.filesRead ?? [],
      });
      break;
    case "tool": {
      const built: ToolEntryData | null = buildToolEntryData(entry);
      if (built === null) break;
      const callId = toolCallId(entry.id);
      let data = built;
      if (built.name === "Agent") {
        data = projectAgentTool(entry, built, agentTasks.get(callId));
      } else if (built.name === "Bash") {
        const shellTask = entry.id.startsWith("r_") ? undefined : shellTasks.get(callId);
        if (shellTask !== undefined) data = projectOpenBashCall(built, shellTask);
      }
      projected.push({ kind: "tool", data });
      break;
    }
  }
  return projected;
}

/** A command whose call has no answer yet; its receipt settles the row and the task list follows it from there. */
function projectOpenBashCall(data: ToolEntryData, task: BackgroundTask): ToolEntryData {
  if (task.queued === true) {
    return {
      ...data,
      status: "queued",
      payload: null,
      backgroundable: false,
      isBackgrounded: false,
      taskRunning: true,
    };
  }
  const elapsedMs = Math.max(0, Date.now() - task.startedAt);
  const shell = SHELLS.get(task.id);
  const progressText = shell
    ? formatBashLiveProgress(shell.stdout.buffer.progress(), elapsedMs)
    : null;
  return {
    ...data,
    status: "running",
    elapsedMs,
    payload: progressText !== null ? { kind: "progress", text: progressText } : null,
    backgroundable: false,
    isBackgrounded: false,
    taskRunning: true,
  };
}

function projectAgentTool(
  entry: TranscriptEntry,
  data: ToolEntryData,
  task: BackgroundTask | undefined,
): ToolEntryData {
  const args = agentArgs(data.args, task);
  const run = entry.id.startsWith("r_") ? undefined : agentTaskRoute(task);
  const backgrounded = data.isBackgrounded === true || task?.isBackgrounded === true;
  // A backgrounded row settles at launch with a frozen projection: it never
  // reads the live task's mutating fields (nested actions), so the settled
  // document stays stable while the task runs — its ticking lives in the
  // footer bullets, and the final state restamps the entry on completion,
  // reflowing the archive once through the non-destructive reflow path.
  const liveFeed = task?.status === "running" && !backgrounded;
  const nested =
    data.nested && data.nested.length > 0
      ? data.nested
      : liveFeed
        ? nestedEntriesFromTask(task)
        : [];
  const completionChip = completionChipFor({ entry, data, args, task });
  return {
    ...data,
    args,
    completionChip,
    nested,
    isBackgrounded: backgrounded,
    // Only a sync (non-backgrounded) task keeps rewriting this row, so only
    // that row must ride the live frame instead of settling into the document.
    ...(liveFeed ? { taskRunning: true } : {}),
    ...(run
      ? { agentRoute: { provider: run.provider, model: run.model }, agentSignInId: run.signInId }
      : {}),
  };
}

function agentArgs(args: unknown, task: BackgroundTask | undefined): unknown {
  if (!task) return args;
  const values = isRecord(args) ? { ...args } : {};
  const currentType = readString(values, "subagent_type");
  if (!currentType || currentType === "general-purpose") values.subagent_type = task.agentName;
  if (!readString(values, "description") && task.description) {
    values.description = task.description;
  }
  return values;
}

function nestedEntriesFromTask(task: BackgroundTask | undefined): ToolNestedEntry[] {
  if (!task) return [];
  return task.actions.map((action) => ({
    toolName: action.toolName,
    args: null,
    running: action.running,
    ...(action.argsLabel.length > 0 ? { argumentLabel: action.argsLabel } : {}),
  }));
}

function completionChipFor(input: {
  entry: TranscriptEntry;
  data: ToolEntryData;
  args: unknown;
  task: BackgroundTask | undefined;
}): AgentChipDescriptor | null {
  const { entry, data, args, task } = input;
  const chip = data.completionChip ?? null;
  if (!chip) return null;

  // The extras come from the frozen entry, never the task record: the chip
  // belongs to a finished row, and the task it describes ages out of the store.
  const description =
    chip.description || readString(args, "description") || task?.description || "";
  const subagentType = chip.subagentType ?? readString(args, "subagent_type");
  const frozenTokens =
    entry.inputTokens !== undefined || entry.outputTokens !== undefined
      ? (entry.inputTokens ?? 0) + (entry.outputTokens ?? 0)
      : undefined;
  const frozenDuration =
    entry.completedAt !== undefined && entry.startedAt !== undefined
      ? Math.max(0, entry.completedAt - entry.startedAt)
      : undefined;
  const frozenToolUses = entry.nested?.length;
  return {
    ...chip,
    description,
    ...(subagentType ? { subagentType } : {}),
    ...(chip.toolUses === undefined && frozenToolUses !== undefined && frozenToolUses > 0
      ? { toolUses: frozenToolUses }
      : {}),
    ...(chip.tokens === undefined && frozenTokens !== undefined ? { tokens: frozenTokens } : {}),
    ...(chip.durationMs === undefined && frozenDuration !== undefined
      ? { durationMs: frozenDuration }
      : {}),
  };
}

function readString(value: unknown, key: string): string | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toolCallId(entryId: string): string {
  return entryId.replace(/^[a-z]+_/, "");
}
