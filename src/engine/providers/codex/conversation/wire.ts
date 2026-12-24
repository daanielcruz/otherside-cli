import { providerEndpoint } from "@/devtools/config.ts";
import { parseVoiceFrame } from "@/engine/providers/_shared/voice-frame.ts";
import type {
  CallSignal,
  ConversationSpeaker,
  WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import {
  voiceConversationInstructions,
  WORK_ANSWER_PREFIX,
  WORK_PROGRESS_PREFIX,
  WORK_SILENT_PREFIX,
} from "@/harness/routines/voice-conversation/index.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { CODEX_CLI_VERSION, ORIGINATOR_HTTP, userAgent } from "../fingerprint.ts";
import { codexServiceModel } from "../models.ts";
import { resolveCodexVoice } from "./voices.ts";

export const VOICE_ALPHA = "quicksilver=v2";
export const VOICE_MODEL = "gpt-live-1.1-codex";
export const VOICE_DATA_CHANNEL_LABEL = "oai-events";
const THREAD_SOURCE = "voice_chat";
const CALL_ID = /^rtc_[^/?#]+$/;

export function voiceCallsUrl(): string {
  return providerEndpoint(
    "codex",
    "voiceCalls",
    "https://chatgpt.com/backend-api/wham/realtime/calls?intent=quicksilver&architecture=avas",
  );
}

/** The live socket of one call: the call id is the last path segment. */
export function voiceLiveUrl(callId: string): string {
  return `${providerEndpoint("codex", "voiceLive", "wss://api.openai.com/v1/live/")}${callId}`;
}

export interface VoiceCallIdentity {
  accessToken: string;
  accountId: string;
  /** The session's thread; the wire also carries it as `session-id`. */
  threadId: string;
  /** One per call: the body's `voice_session_id` and the live socket's `x-session-id`. */
  voiceSessionId: string;
  /** The folder the session works in; the voice model's instructions name it. */
  projectFolder: string;
  /** BCP-47 tag of the language the voice opens the call in; the instructions name it. */
  language?: string | undefined;
  /** The session's coding model and reasoning effort, reported when the session runs on Codex. */
  model?: string | undefined;
  effort?: string | undefined;
}

function turnMetadata(identity: VoiceCallIdentity): string {
  return JSON.stringify({
    thread_source: THREAD_SOURCE,
    ...(identity.model ? { backend_model_name: codexServiceModel(identity.model) } : {}),
    ...(identity.model && identity.effort ? { backend_thinking_effort: identity.effort } : {}),
  });
}

/** Call create headers, in wire order. No cookie, no attestation, no browser headers. */
export function callCreateHeaders(identity: VoiceCallIdentity): Array<[string, string]> {
  return [
    ["authorization", `Bearer ${identity.accessToken}`],
    ["chatgpt-account-id", identity.accountId],
    ["content-type", "application/json"],
    ["openai-alpha", VOICE_ALPHA],
    ["originator", ORIGINATOR_HTTP],
    ["session-id", identity.threadId],
    ["thread-id", identity.threadId],
    ["x-codex-turn-metadata", turnMetadata(identity)],
    ["user-agent", userAgent()],
  ];
}

export function callCreateBody(identity: VoiceCallIdentity, offer: string, voice?: string): string {
  const instructions = voiceConversationInstructions({
    projectFolder: identity.projectFolder,
    language: identity.language,
  });
  return JSON.stringify({
    sdp: withoutCandidates(offer),
    session: {
      audio: { output: { voice: resolveCodexVoice(voice) } },
      delegation: { type: "client" },
      // The service answers from its own prompt whatever `instructions` says; the voice model
      // follows ours only when it also opens the call as a developer message.
      initial_items: [
        {
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: instructions }],
        },
      ],
      instructions,
      model: VOICE_MODEL,
      voice_session_id: identity.voiceSessionId,
    },
  });
}

/** Live socket upgrade headers after the ones the socket library writes, in wire order. */
export function liveSocketHeaders(
  identity: VoiceCallIdentity,
  url: string,
): Record<string, string> {
  return {
    Host: new URL(url).host,
    "user-agent": userAgent(),
    originator: ORIGINATOR_HTTP,
    "chatgpt-account-id": identity.accountId,
    authorization: `Bearer ${identity.accessToken}`,
    version: CODEX_CLI_VERSION,
    "openai-alpha": VOICE_ALPHA,
    "x-session-id": identity.voiceSessionId,
    "session-id": identity.threadId,
    "thread-id": identity.threadId,
    "x-codex-turn-metadata": JSON.stringify({ thread_source: THREAD_SOURCE }),
  };
}

/** The offer goes out before its addresses are known, without candidate lines. */
export function withoutCandidates(sdp: string): string {
  return sdp
    .split("\r\n")
    .filter((line) => !line.startsWith("a=candidate:") && line !== "a=end-of-candidates")
    .join("\r\n");
}

/** The call id named by the `Location` of a created call, or null when it names none. */
export function callIdFromLocation(location: string | null): string | null {
  const id = location?.split("?")[0]?.split("/").pop() ?? "";
  return CALL_ID.test(id) ? id : null;
}

export function isSessionDescription(text: string): boolean {
  return text.trimStart().startsWith("v=0");
}

/** What a server frame means; a turn's text so far is kept from `turn.created` for its deltas. */
export type LiveFrame =
  | { kind: "started" }
  | { kind: "signal"; signal: CallSignal }
  | { kind: "ignored" };

/**
 * Reads the live socket's frames. A turn arrives as its first piece, one delta per later
 * piece and its whole text at the end; every speech signal carries the turn's text so far.
 */
export class LiveFrameReader {
  private readonly turns = new Map<string, { speaker: ConversationSpeaker; text: string }>();

  read(text: string): LiveFrame {
    const frame = parseVoiceFrame(text);
    if (frame === null) return { kind: "ignored" };
    switch (frame.type) {
      case "session.started":
        return { kind: "started" };
      case "turn.created":
      case "turn.done":
        return this.turn(frame.turn, frame.type === "turn.done");
      case "turn.delta":
        return this.delta(frame);
      case "delegation.created":
        return delegation(frame.item);
      case "session.usage.updated":
        return usage(frame);
      default:
        return { kind: "ignored" };
    }
  }

  private turn(turn: unknown, final: boolean): LiveFrame {
    if (!isRecord(turn) || typeof turn.id !== "string" || typeof turn.transcript !== "string") {
      return { kind: "ignored" };
    }
    const speaker = turn.role === "user" ? "user" : turn.role === "assistant" ? "model" : null;
    if (speaker === null) return { kind: "ignored" };
    if (final) this.turns.delete(turn.id);
    else this.turns.set(turn.id, { speaker, text: turn.transcript });
    return {
      kind: "signal",
      signal: { kind: "speech", speaker, turnId: turn.id, text: turn.transcript, final },
    };
  }

  private delta(frame: Record<string, unknown>): LiveFrame {
    const { turn_id: turnId, delta } = frame;
    if (typeof turnId !== "string" || typeof delta !== "string") return { kind: "ignored" };
    const turn = this.turns.get(turnId);
    if (!turn) return { kind: "ignored" };
    turn.text += delta;
    return {
      kind: "signal",
      signal: { kind: "speech", speaker: turn.speaker, turnId, text: turn.text, final: false },
    };
  }
}

function delegation(item: unknown): LiveFrame {
  if (!isRecord(item) || typeof item.id !== "string" || !Array.isArray(item.content)) {
    return { kind: "ignored" };
  }
  const text = item.content
    .flatMap((part) => (isRecord(part) && typeof part.text === "string" ? [part.text] : []))
    .join("");
  return { kind: "signal", signal: { kind: "work", request: { id: item.id, text } } };
}

function usage(frame: Record<string, unknown>): LiveFrame {
  const counted = isRecord(frame.usage) ? frame.usage.audio_duration_ms : undefined;
  const limit = isRecord(frame.usage_limit) ? frame.usage_limit : {};
  const status = typeof limit.status === "string" ? limit.status : null;
  const resetSeconds = typeof limit.reset_seconds === "number" ? limit.reset_seconds : null;
  return {
    kind: "signal",
    signal: {
      kind: "usage",
      usage: {
        audioMilliseconds: typeof counted === "number" ? counted : 0,
        limit: status === null ? null : { status, resetSeconds },
      },
    },
  };
}

/**
 * A reply to a delegation: progress on the commentary channel; the answer, and nothing to
 * add, on the speakable one.
 */
/** A reply the voice may say. */
type SpokenWorkReply = Exclude<WorkReply, { kind: "step" } | { kind: "joinedOthersWork" }>;

/**
 * The frame that tells the voice a reply to its delegation; null for the session's moves on
 * the work, which this wire does not carry.
 */
export function workReplyFrame(requestId: string, reply: WorkReply): string | null {
  if (reply.kind === "step" || reply.kind === "joinedOthersWork") return null;
  return JSON.stringify({
    type: "delegation.context.append",
    delegation_item_id: requestId,
    channel: reply.kind === "progress" ? "commentary" : "speakable",
    content: [{ type: "input_text", text: replyText(reply) }],
  });
}

export function sessionAnswerFrame(text: string): string {
  return JSON.stringify({
    type: "session.context.append",
    content: [{ type: "input_text", text }],
  });
}

function replyText(reply: SpokenWorkReply): string {
  switch (reply.kind) {
    case "progress":
      return `${WORK_PROGRESS_PREFIX}${reply.text}`;
    case "final":
      return `${WORK_ANSWER_PREFIX}${reply.text}`;
    case "silent":
      return `${WORK_SILENT_PREFIX}${reply.reason}`;
  }
}
