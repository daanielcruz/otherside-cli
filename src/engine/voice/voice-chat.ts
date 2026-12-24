import {
  type AttachmentRecord,
  type VoiceChatAttachment,
  type VoiceChatEndCause,
  type VoiceChatLine,
  type VoiceChatStartedAttachment,
  type VoiceChatTalkLine,
} from "@/engine/session/index.ts";
import { formatClockTime } from "@/kernel/std/text/clock-time.ts";
import { formatDuration } from "@/kernel/std/text/format.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import type {
  ConversationEvent,
  SpokenChat,
  WorkReply,
  WorkRequest,
} from "./conversation/contract.ts";
import { revisedLineIndex } from "./conversation/utterance.ts";

export const VOICE_CHAT_TITLE = "Voice transcript";
const WORK_HANDED_OVER = "Work handed over to the session";

/** Markup blocks a provider wraps around a request: instructions and context, not the ask. */
const MARKUP_BLOCK = /<([a-z_]+)>([\s\S]*?)<\/\1>/g;
/** A line the user spoke in a block's dated log of the exchange: `[time] user: "words"`. */
const USER_LINE = /^(?:\[[^\]]*\]\s*)?user:\s*"(.*)"\s*$/;

/**
 * What a handed-over request asks, in words: the text outside the markup around it, or, when
 * the request is only markup, the last line the user spoke in its log of the exchange. Empty
 * when neither is there.
 */
export function spokenRequestWords(text: string): string {
  const outside = text.replace(MARKUP_BLOCK, " ").replace(/\s+/g, " ").trim();
  if (outside.length > 0) return outside;
  const spoken = [...text.matchAll(MARKUP_BLOCK)].flatMap((block) =>
    (block[2] ?? "").split("\n").flatMap((line) => {
      const words = USER_LINE.exec(line.trim())?.[1]?.trim();
      return words ? [words] : [];
    }),
  );
  return spoken.at(-1) ?? "";
}

/** A request handed over by voice as its row shows it: its words, or all of it when it has none. */
export function spokenRowText(text: string): string {
  return spokenRequestWords(text) || text.trim();
}

type WorkLine = Extract<VoiceChatLine, { speaker: "work" }>;
type TalkLine = VoiceChatTalkLine;
type TranscriptEvent = Extract<ConversationEvent, { kind: "transcript" }>;

/** A finished turn as the log keeps it; `revises` is the line of the same utterance whose words it replaced. */
export interface KeptTalk {
  line: VoiceChatTalkLine;
  revises?: VoiceChatTalkLine;
}

function isTalkLine(line: VoiceChatLine | undefined): line is TalkLine {
  return line !== undefined && line.speaker !== "work";
}

/**
 * Keeps what a spoken conversation said, in order, as text: each finished turn, and each
 * request handed to the session where it was handed over, with its answer. A request handed
 * over while the user is still speaking follows that turn.
 */
export class VoiceChatLog {
  private readonly kept: VoiceChatLine[] = [];
  private readonly work = new Map<string, WorkLine>();
  private readonly userLines = new Map<string, TalkLine>();
  private waiting: WorkLine[] = [];
  private userSpeaking = false;

  /** `onTalk` is given each finished turn the moment the log keeps it. */
  constructor(
    private readonly now: () => number,
    private readonly onTalk?: (talk: KeptTalk) => void,
  ) {}

  get lines(): VoiceChatLine[] {
    return [...this.kept, ...this.waiting];
  }

  /**
   * The provider's own account of the call, which is what was said; each moment it marks
   * work handed over takes the request and answer this log kept, in order.
   */
  linesFrom(chat: SpokenChat): VoiceChatLine[] {
    const work = this.lines.filter((line): line is WorkLine => line.speaker === "work");
    const lines = chat.lines.map((line): VoiceChatLine => {
      const at = new Date(line.at).toISOString();
      if (line.speaker !== "work") return { ...line, at };
      return { ...work.shift(), speaker: "work", at };
    });
    return [...lines, ...work];
  }

  hear(event: ConversationEvent): void {
    if (event.kind === "work") {
      this.handedOver(event.request);
      return;
    }
    if (event.kind !== "transcript") return;
    if (!event.final) {
      if (event.speaker === "user") this.userSpeaking = true;
      return;
    }
    if (event.speaker === "model") this.release();
    if (event.text.trim().length > 0) this.keep(event);
    if (event.speaker === "user") {
      this.userSpeaking = false;
      this.release();
    }
  }

  /**
   * Keeps a finished turn as a new line, or, when it closes the utterance the latest user
   * line closed, as that line's new words in its place.
   */
  private keep(event: TranscriptEvent): void {
    const line: TalkLine = {
      speaker: event.speaker,
      text: event.text.trim(),
      at: this.at(),
      ...(event.interrupted ? { interrupted: true as const } : {}),
      ...(event.speaker === "user" ? { turnId: event.turnId } : {}),
    };
    const index = revisedLineIndex(this.kept, line);
    const earlier = this.kept[index];
    if (!isTalkLine(earlier)) {
      this.kept.push(line);
      this.onTalk?.({ line });
      if (event.speaker === "user" && event.lineId !== undefined) {
        this.userLines.set(event.lineId, line);
      }
      return;
    }
    const revised: TalkLine = {
      ...earlier,
      text: line.text,
      ...(line.turnId !== undefined ? { turnId: line.turnId } : {}),
    };
    this.kept[index] = revised;
    for (const [id, spoken] of this.userLines) {
      if (spoken === earlier) this.userLines.set(id, revised);
    }
    if (event.lineId !== undefined) this.userLines.set(event.lineId, revised);
    this.onTalk?.({ line: revised, revises: earlier });
  }

  answered(requestId: string, reply: WorkReply): void {
    if (reply.kind !== "final") return;
    const line = this.work.get(requestId);
    if (!line) return;
    line.answer = reply.text;
    if (reply.failed) line.failed = true;
  }

  private handedOver(request: WorkRequest): void {
    for (const id of request.fromLines ?? []) {
      const spoken = this.userLines.get(id);
      if (spoken) spoken.becameWork = true;
    }
    const words = spokenRequestWords(request.text);
    const line: WorkLine = {
      speaker: "work",
      at: this.at(),
      ...(words.length > 0 ? { request: words } : {}),
    };
    this.work.set(request.id, line);
    if (this.userSpeaking) this.waiting.push(line);
    else this.kept.push(line);
  }

  private release(): void {
    this.kept.push(...this.waiting);
    this.waiting = [];
  }

  private at(): string {
    return new Date(this.now()).toISOString();
  }
}

export function voiceChatStartedRecord(
  conversationId: string,
  provider: string,
  startedAt: number,
): AttachmentRecord {
  const at = new Date(startedAt).toISOString();
  return {
    type: "attachment",
    ts: at,
    uuid: crypto.randomUUID(),
    attachment: { type: "voice_chat_started", conversationId, provider, startedAt: at },
  };
}

/** A spoken conversation that ended, with its times as the agent's clock read them. */
export function endedVoiceChat(chat: {
  conversationId: string;
  provider: string;
  startedAt: number;
  stoppedAt: number;
  cause: VoiceChatEndCause;
  lines: VoiceChatLine[];
}): VoiceChatAttachment {
  return {
    type: "voice_chat",
    conversationId: chat.conversationId,
    provider: chat.provider,
    startedAt: new Date(chat.startedAt).toISOString(),
    stoppedAt: new Date(chat.stoppedAt).toISOString(),
    durationMs: Math.max(0, chat.stoppedAt - chat.startedAt),
    cause: chat.cause,
    lines: chat.lines,
  };
}

export function voiceChatRecord(chat: VoiceChatAttachment): AttachmentRecord {
  return { type: "attachment", ts: chat.stoppedAt, uuid: crypto.randomUUID(), attachment: chat };
}

export function readVoiceChatStarted(attachment: unknown): VoiceChatStartedAttachment | null {
  if (!isRecord(attachment) || attachment.type !== "voice_chat_started") return null;
  if (typeof attachment.startedAt !== "string" || typeof attachment.provider !== "string")
    return null;
  return {
    type: "voice_chat_started",
    conversationId: typeof attachment.conversationId === "string" ? attachment.conversationId : "",
    provider: attachment.provider,
    startedAt: attachment.startedAt,
  };
}

/**
 * One stored line of a call. A line whose words expired was emptied and is read as not said;
 * work keeps its place, without the words it was asked in.
 */
function readLine(line: unknown): VoiceChatLine[] {
  if (!isRecord(line) || typeof line.at !== "string") return [];
  if (line.speaker === "work") {
    return [
      {
        speaker: "work",
        at: line.at,
        ...(typeof line.request === "string" && line.request.length > 0
          ? { request: line.request }
          : {}),
        ...(typeof line.answer === "string" ? { answer: line.answer } : {}),
        ...(line.failed === true ? { failed: true as const } : {}),
      },
    ];
  }
  if (line.speaker !== "user" && line.speaker !== "model") return [];
  if (typeof line.text !== "string" || line.text.length === 0) return [];
  return [
    {
      speaker: line.speaker,
      text: line.text,
      at: line.at,
      ...(line.interrupted === true ? { interrupted: true as const } : {}),
      ...(line.becameWork === true ? { becameWork: true as const } : {}),
    },
  ];
}

const END_CAUSES: readonly VoiceChatEndCause[] = [
  "stopped",
  "refused",
  "lost",
  "devices",
  "sessionClosed",
  "shutdown",
];

export function readVoiceChat(attachment: unknown): VoiceChatAttachment | null {
  if (!isRecord(attachment) || attachment.type !== "voice_chat") return null;
  const { startedAt, stoppedAt, durationMs, provider } = attachment;
  if (typeof startedAt !== "string" || typeof stoppedAt !== "string") return null;
  if (typeof durationMs !== "number" || typeof provider !== "string") return null;
  const cause = END_CAUSES.find((known) => known === attachment.cause) ?? "stopped";
  return {
    type: "voice_chat",
    conversationId: typeof attachment.conversationId === "string" ? attachment.conversationId : "",
    provider,
    startedAt,
    stoppedAt,
    durationMs,
    cause,
    lines: Array.isArray(attachment.lines) ? attachment.lines.flatMap(readLine) : [],
  };
}

export function voiceChatStartedText(
  started: Pick<VoiceChatStartedAttachment, "startedAt">,
): string {
  return `Started voice chat · ${formatClockTime(new Date(started.startedAt))}`;
}

export function voiceChatStoppedText(chat: Pick<VoiceChatAttachment, "durationMs">): string {
  return `Stopped voice chat · ${formatDuration(chat.durationMs)}`;
}

/** The card's second line: when it started and how long it lasted. */
export function voiceChatWhen(chat: Pick<VoiceChatAttachment, "startedAt" | "durationMs">): string {
  return `${formatClockTime(new Date(chat.startedAt))} · ${formatDuration(chat.durationMs)}`;
}

/** One line of the transcript as a reader reads it; `provider` names the voice. */
export function voiceChatLineText(line: VoiceChatLine, provider: string): string {
  if (line.speaker === "work") {
    const asked = line.request ? `${WORK_HANDED_OVER}: ${line.request}` : WORK_HANDED_OVER;
    if (line.answer === undefined) return asked;
    return `${asked} — ${line.failed ? "it did not finish" : "answered"}: ${line.answer}`;
  }
  const who = line.speaker === "user" ? "You" : provider;
  return `${who}: ${line.text}${line.interrupted ? " (cut off)" : ""}`;
}
