import { agentMessageFromUserRecord } from "@/engine/agents/agent-message.ts";
import { computerUseOutcome } from "@/engine/background/tasks/notification.ts";
import { isInterruptionMessage } from "@/engine/queue/runtime/interruption-text.ts";
import { type BashTurnParts, parseBashTurnText } from "@/engine/queue/turn/bash-input.ts";
import { stripCommandMarkup } from "@/engine/session/index.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import {
  decodeTaskNoticeXml,
  isUnownedNotification,
  taskNoticeTextFromNotification,
} from "@/engine/session/transcript/record-format.ts";
import { spokenRowText } from "@/engine/voice/voice-chat.ts";
import { stringifyForDisplay } from "@/kernel/std/text/json-display.ts";
import type { AgentMessage } from "@/kernel/std/types/agent-message.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import type { TranscriptEntry, TranscriptImage } from "@/ui/transcript/types.ts";

export {
  formatToolInput,
  taskNoticeTextFromNotification,
  taskNotificationFromAttachment,
} from "@/engine/session/transcript/record-format.ts";

export function transcriptImagesFromRecord(
  record: Extract<SessionRecord, { type: "user_message" }>,
): TranscriptImage[] {
  if (Array.isArray(record.pastedImages) && record.pastedImages.length > 0) {
    return record.pastedImages.map((img) => ({
      id: img.id,
      mediaType: img.mediaType,
      ...(img.localPath ? { localPath: img.localPath } : {}),
    }));
  }
  const blocks = Array.isArray(record.inlineImages) ? record.inlineImages : [];
  return blocks.flatMap((block, index) => {
    if (block.type !== "image") return [];
    const id = record.imagePasteIds?.[index];
    return id === undefined
      ? [{ mediaType: block.source.media_type }]
      : [{ id, mediaType: block.source.media_type }];
  });
}

type TaskNoticeStatus = "failed" | "killed" | "completed";
type TaskNoticeKind = "shell" | "workflow" | "agent";

function taskNoticeStatus(status: string | undefined): TaskNoticeStatus {
  if (status === "failed" || status === "error") return "failed";
  if (status === "killed") return "killed";
  return "completed";
}

function taskNoticeKind(label: string | undefined): TaskNoticeKind {
  if (label === "Background command") return "shell";
  if (label === "Dynamic workflow") return "workflow";
  return "agent";
}

/**
 * The completion row a replayed notification shows. `commandName` names the
 * slash command whose fork sent it: that row also carries the fork's answer,
 * as it did live.
 */
export function taskNoticeReplayTextFromNotification(
  content: string,
  commandName?: string,
): string {
  const outcome = computerUseOutcome(content);
  if (outcome) return JSON.stringify({ taskKind: "computer-use", ...outcome });
  const summary = taskNoticeTextFromNotification(content);
  // Summary shapes: `Agent "X" finished`, `… failed: <error>`,
  // `… was stopped[ by user| by parent agent]`, `Background command "X" completed
  // (exit code N)` / `failed with exit code N` / `was stopped`, and the
  // workflow variants of the same. The verb anchors the description; error
  // text, attribution, exit code, and ` · duration` ride after it.
  const match = summary.match(
    /^(Agent|Background command|Dynamic workflow) "([\s\S]*)" (?:finished|completed|failed|was stopped)/,
  );
  // A notification no task owns (a hook rewake, a goal check-in) is its summary alone.
  if (match === null && isUnownedNotification(content)) return summary;
  const exitMatch = summary.match(/(?:\(exit code (-?\d+)\)|failed with exit code (-?\d+))/);
  const durationSuffix = summary.match(/ · ((?:\d+\s*(?:ms|h|m|s)\s*)+)$/)?.[1];
  const statusText = content.match(/<status>([^<]+)<\/status>/)?.[1];
  const status = taskNoticeStatus(statusText);
  const durationTag = Number(content.match(/<duration_ms>(\d+)<\/duration_ms>/)?.[1]);
  const durationMs = Number.isFinite(durationTag)
    ? durationTag
    : parseNoticeDuration(durationSuffix);
  const taskId = content.match(/<task-id>([^<]+)<\/task-id>/)?.[1]?.trim();
  const toolUseId = content.match(/<tool-use-id>([^<]+)<\/tool-use-id>/)?.[1]?.trim();
  const taskKind = taskNoticeKind(match?.[1]);
  const exitCodeText = exitMatch?.[1] ?? exitMatch?.[2];
  const exitCode = exitCodeText === undefined ? undefined : Number(exitCodeText);
  const structuredError = decodeTaskNoticeXml(
    content.match(/<error>([\s\S]*?)<\/error>/)?.[1]?.trim(),
  );
  const legacyError =
    status === "failed" && taskKind !== "shell"
      ? decodeTaskNoticeXml(summary.match(/ failed: ([\s\S]+?)(?: · [\d\shms]+)?$/)?.[1]?.trim())
      : undefined;
  const error = structuredError || legacyError;
  const result =
    commandName !== undefined && status === "completed"
      ? decodeTaskNoticeXml(content.match(/<result>([\s\S]*?)<\/result>/)?.[1])
      : undefined;
  return JSON.stringify({
    taskKind,
    status,
    description: match?.[2] ?? summary,
    durationMs,
    ...(taskId ? { taskId } : {}),
    ...(toolUseId ? { toolUseId } : {}),
    ...(exitCode !== undefined ? { exitCode } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(commandName !== undefined ? { commandName } : {}),
    ...(result !== undefined && result.length > 0 ? { result } : {}),
  });
}

function parseNoticeDuration(value: string | undefined): number {
  if (value === undefined) return 0;
  let total = 0;
  for (const match of value.matchAll(/(\d+)\s*(ms|h|m|s)/g)) {
    const amount = Number(match[1]);
    if (match[2] === "h") total += amount * 3_600_000;
    else if (match[2] === "m") total += amount * 60_000;
    else if (match[2] === "s") total += amount * 1_000;
    else total += amount;
  }
  return total;
}

const CONTROL_PLANE_BLOCKS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/gi,
  /<task-notification>[\s\S]*?<\/task-notification>/gi,
];

export const COMPACT_LOCAL_COMMANDS = ["goal", "model", "effort", "fast"] as const;
const COMPACT_LOCAL_COMMAND_SET: ReadonlySet<string> = new Set(COMPACT_LOCAL_COMMANDS);

export function isCompactLocalCommand(commandName: string): boolean {
  return COMPACT_LOCAL_COMMAND_SET.has(commandName);
}

export function stripControlPlaneMarkup(text: string, isMeta = false): string {
  let out = isMeta ? (stripCommandMarkup(text) ?? "") : text;
  for (const re of CONTROL_PLANE_BLOCKS) out = out.replace(re, "");
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function askAnswerEntryFromMeta(meta: ToolResultMeta, id: string): TranscriptEntry | null {
  if (meta.kind !== "ask") return null;
  if (meta.declined) {
    return {
      id,
      kind: "ask_answer",
      text: "User declined to answer questions",
      askPayload: { declined: true },
    };
  }
  if (meta.answers.length === 0) return null;
  return {
    id,
    kind: "ask_answer",
    text: "",
    askPayload: { declined: false, answers: meta.answers },
  };
}

function askAnswerEntryFromContent(content: string, id: string): TranscriptEntry | null {
  if (content.startsWith("The user cancelled") || content.startsWith("The user wants to clarify")) {
    return {
      id,
      kind: "ask_answer",
      text: "User declined to answer questions",
      askPayload: { declined: true },
    };
  }
  if (content.startsWith("User has answered your questions:")) {
    const raw = content.slice("User has answered your questions:".length).trim();
    const dotIndex = raw.lastIndexOf('". ');
    const qaPart = dotIndex >= 0 ? raw.slice(0, dotIndex + 1) : raw;
    const pairs = qaPart.split(/,\s*(?=")/).map((segment) => {
      const match = segment.trim().match(/^"(.+?)"="(.+?)"$/);
      if (!match) return null;
      return { question: match[1] ?? "", answer: match[2] ?? "" };
    });
    const answers = pairs.filter((p): p is { question: string; answer: string } => p !== null);
    if (answers.length === 0) return null;
    return {
      id,
      kind: "ask_answer",
      text: "",
      askPayload: { declined: false, answers },
    };
  }
  return null;
}

export function askAnswerEntry(
  content: string,
  id: string,
  meta?: ToolResultMeta,
): TranscriptEntry | null {
  if (meta) {
    const fromMeta = askAnswerEntryFromMeta(meta, id);
    if (fromMeta) return fromMeta;
  }
  return askAnswerEntryFromContent(content, id);
}

export function resultToText(result: unknown): string {
  return stringifyForDisplay(result);
}

export function augmentAgentResult(resultText: string, args: unknown): string {
  const trimmed = resultText.trim();
  if (!trimmed.startsWith("{")) return resultText;
  let parsed: unknown;
  try {
    parsed = JSON.parse(resultText);
  } catch {
    return resultText;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return resultText;
  const obj = parsed as Record<string, unknown>;
  if (!args || typeof args !== "object") return resultText;
  const argObj = args as Record<string, unknown>;
  if (typeof argObj.subagent_type === "string" && obj.subagent_type === undefined) {
    obj.subagent_type = argObj.subagent_type;
  }
  if (typeof argObj.description === "string" && obj.description === undefined) {
    obj.description = argObj.description;
  }
  return JSON.stringify(obj);
}

/** How a user message record shows on screen. */
export type UserRecordRow =
  | { kind: "interruption" }
  | { kind: "task_notice" }
  | { kind: "agent_message"; message: AgentMessage }
  | { kind: "bash_input"; turn: BashTurnParts }
  | { kind: "user"; text: string; images: TranscriptImage[] };

/**
 * The replayed transcript and the rewind cut both read this, so a cut that
 * counts back over user rows counts exactly the rows the screen showed. Null
 * when the record shows no row at all.
 */
export function userRecordRow(
  record: Extract<SessionRecord, { type: "user_message" }>,
): UserRecordRow | null {
  if (record.modelOnly === true) return null;
  const agentMessage = agentMessageFromUserRecord(record);
  if (agentMessage !== null) return { kind: "agent_message", message: agentMessage };
  if (isInterruptionMessage(record.content)) return { kind: "interruption" };
  if (record.content.trimStart().startsWith("<task-notification>")) return { kind: "task_notice" };
  const bashTurn = parseBashTurnText(record.content);
  if (bashTurn !== null) return { kind: "bash_input", turn: bashTurn };
  const text = record.fromVoice
    ? spokenRowText(record.content)
    : stripControlPlaneMarkup(record.content, record.isMeta === true);
  const images = transcriptImagesFromRecord(record);
  if (text.length === 0 && images.length === 0) return null;
  return { kind: "user", text, images };
}

export function producesUserTranscriptEntry(record: SessionRecord): boolean {
  if (record.type !== "user_message") return false;
  if ("isSidechain" in record && record.isSidechain) return false;
  return userRecordRow(record)?.kind === "user";
}

export function findRewindCutIndex(
  records: SessionRecord[],
  selectedAnchor: string | undefined,
  userDroppedCount: number,
): number {
  if (typeof selectedAnchor === "string") {
    const byUuid = records.findIndex((r) => r.type === "user_message" && r.uuid === selectedAnchor);
    if (byUuid >= 0) return byUuid;
  }
  if (userDroppedCount <= 0) return records.length;
  let seen = 0;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const record = records[i];
    if (!record || !producesUserTranscriptEntry(record)) continue;
    seen += 1;
    if (seen === userDroppedCount) return i;
  }
  return records.length;
}
