import { providerEndpoint } from "@/devtools/config.ts";
import { isTypedMessage, parseVoiceFrame } from "@/engine/providers/_shared/voice-frame.ts";
import type { CallSignal } from "@/engine/voice/conversation/contract.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { cliUserAgent } from "../client-identity.ts";

export const VOICE_PROTOCOL = "2.1";
export const VOICE_MEDIA = "webrtc";

const VOICE_CALL_BASE = "wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/";
const CLIENT_PLATFORM = "claude_code_cli";
const CAPABILITIES = [
  "webrtc_media",
  "agent_peer",
  "agent_chat_store",
  "agent_chat_marks",
] as const;
const AGENT_PATH = "local";
const AGENT_CHAT = "code-local";
const CONNECT_REASON = "initial";
const ENTRY_SOURCE = "code_composer";
const EPOCH_MILLISECONDS_THRESHOLD = 1e12;
const EPOCH_SECONDS_THRESHOLD = 1e9;
const SPEED_DECIMALS = 2;
const LIMIT_STATUSES_NOT_REACHED = ["within_limit", "approaching_limit"];

export interface VoiceCallUrlOptions {
  organizationUuid: string;
  sessionId: string;
  timezone?: string;
  /** The BCP-47 tag the call is spoken in. */
  language?: string;
  voice?: string;
  /** The speaking speed, as a rate the service applies itself. */
  speed?: number;
}

export function voiceCallUrl({
  organizationUuid,
  sessionId,
  timezone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  language,
  voice,
  speed,
}: VoiceCallUrlOptions): string {
  const base = providerEndpoint("anthropic", "voiceCall", VOICE_CALL_BASE);
  const prefix = base.endsWith("/") ? base : `${base}/`;
  const params = new URLSearchParams({
    capabilities: CAPABILITIES.join(","),
    agent_path: AGENT_PATH,
    agent_chat: AGENT_CHAT,
    agent_subject: sessionId,
    connect_reason: CONNECT_REASON,
    client_platform: CLIENT_PLATFORM,
    entry_source: ENTRY_SOURCE,
    timezone,
  });
  if (language !== undefined) params.set("language", language);
  if (voice !== undefined) params.set("voice", voice);
  if (speed !== undefined) params.set("tts_speed", speed.toFixed(SPEED_DECIMALS));
  return `${prefix}${encodeURIComponent(organizationUuid)}/agent_chat?${params}`;
}

export function voiceSocketHeaders(accessToken: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": cliUserAgent("cli"),
    "anthropic-client-platform": CLIENT_PLATFORM,
    "x-app": "cli",
  };
}

export function mediaOfferFrame(sdp: string): string {
  return JSON.stringify({ type: "media_offer", data: { sdp } });
}

export function keepAliveFrame(): string {
  return JSON.stringify({ type: "keep_alive" });
}

export function clockSyncPingFrame(): string {
  return JSON.stringify({ type: "clock_sync_ping" });
}

export function agentChatRowsFrame(readId: number | string, rows: readonly unknown[] = []): string {
  return JSON.stringify({
    type: "agent_chat_rows",
    data: { read_id: readId, outcome: "read", rows },
  });
}

export type ChatLineOutcome = "taken" | "already" | "refused" | "unmarked";

export function agentChatLineResultFrame(
  messageUuid: string,
  outcome: ChatLineOutcome = "taken",
): string {
  return JSON.stringify({
    type: "agent_chat_line_result",
    data: { message_uuid: messageUuid, outcome },
  });
}

export function playbackCompleteFrame(): string {
  return JSON.stringify({ type: "playback_complete" });
}

export interface ReplyAudioMetrics {
  received_audio_reply_bps: number;
  received_audio_reply_score: number;
  received_audio_reply_turn_id: string;
}

export function clientMetricsFrame(data: ReplyAudioMetrics): string {
  return JSON.stringify({ type: "client_metrics", data });
}

export function closeStreamFrame(): string {
  return JSON.stringify({ type: "close_stream" });
}

export function agentPeerFrame(data: Record<string, unknown>): string {
  return JSON.stringify({ type: "agent_peer", data });
}

export type ServerFrame =
  | {
      kind: "initialized";
      sessionId: string | null;
      protocol: string | null;
      media: string | null;
      agentPath: string | null;
    }
  | { kind: "mediaAnswer"; sdp: string }
  | { kind: "agentPeer"; data: Record<string, unknown> }
  | { kind: "chatRead"; readId: number | string }
  | {
      kind: "chatLine";
      messageUuid: string;
      signal?: CallSignal;
      /** The call already took this line: it is told so, and the line is not heard again. */
      repeated?: true;
    }
  | { kind: "playbackStart"; turnId: string | null }
  | { kind: "playbackEnd"; turnId: string | null }
  | { kind: "playbackStop" }
  | { kind: "error"; errorType: string | null; code: string | null; message: string | null }
  | { kind: "signal"; signal: CallSignal }
  | { kind: "ignored" };

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseResetSeconds(limit: Record<string, unknown>, now: () => number): number | null {
  const relative = limit.reset_seconds;
  if (typeof relative === "number" && Number.isFinite(relative)) {
    return Math.max(0, Math.round(relative));
  }
  const resetsAt = limit.resetsAt;
  if (typeof resetsAt !== "number" || !Number.isFinite(resetsAt)) return null;
  if (resetsAt >= EPOCH_MILLISECONDS_THRESHOLD) {
    return Math.max(0, Math.round((resetsAt - now()) / 1000));
  }
  if (resetsAt >= EPOCH_SECONDS_THRESHOLD) {
    return Math.max(0, Math.round(resetsAt - now() / 1000));
  }
  return Math.max(0, Math.round(resetsAt));
}

export class VoiceFrameReader {
  private userTurnSequence = 0;
  private userTurnId: string | null = null;
  private modelTurn: { id: string; text: string } | null = null;
  private readonly takenLineIds = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  read(raw: string): ServerFrame {
    const frame = parseVoiceFrame(raw);
    if (frame === null) return { kind: "ignored" };
    switch (frame.type) {
      case "session_server_initialized":
        return this.readInitialized(frame.data);
      case "media_answer":
        return this.readMediaAnswer(frame.data);
      case "agent_peer":
        return isRecord(frame.data) ? { kind: "agentPeer", data: frame.data } : { kind: "ignored" };
      case "agent_chat_read":
        return this.readChatRead(frame.read_id);
      case "transcription_start":
        this.userTurnId = `user-${++this.userTurnSequence}`;
        return { kind: "ignored" };
      case "transcript_empty":
        this.userTurnId = null;
        return { kind: "ignored" };
      case "transcript_interim":
        return this.readTranscriptInterim(frame.text);
      case "agent_chat_line":
        return this.readChatLine(frame.data);
      case "message_sse":
        return this.readMessageSse(frame.event);
      case "server_interrupt":
        return { kind: "signal", signal: { kind: "interrupted" } };
      case "playback_start":
        return { kind: "playbackStart", turnId: this.readTurnId(frame) };
      case "playback_end":
        return { kind: "playbackEnd", turnId: this.readTurnId(frame) };
      case "playback_stop":
        return { kind: "playbackStop" };
      case "error":
        return this.readError(frame.data);
      default:
        return { kind: "ignored" };
    }
  }

  private readInitialized(data: unknown): ServerFrame {
    const body = isRecord(data) ? data : {};
    return {
      kind: "initialized",
      sessionId: stringOrNull(body.session_id),
      protocol: stringOrNull(body.protocol),
      media: stringOrNull(body.media),
      agentPath: stringOrNull(body.agent_path),
    };
  }

  private readMediaAnswer(data: unknown): ServerFrame {
    const sdp = isRecord(data) ? stringOrNull(data.sdp) : null;
    return sdp ? { kind: "mediaAnswer", sdp } : { kind: "ignored" };
  }

  private readChatRead(readId: unknown): ServerFrame {
    if (typeof readId !== "number" && typeof readId !== "string") return { kind: "ignored" };
    return { kind: "chatRead", readId };
  }

  private readTranscriptInterim(text: unknown): ServerFrame {
    if (typeof text !== "string") return { kind: "ignored" };
    this.userTurnId ??= `user-${++this.userTurnSequence}`;
    return {
      kind: "signal",
      signal: {
        kind: "speech",
        speaker: "user",
        turnId: this.userTurnId,
        text,
        final: false,
      },
    };
  }

  private readChatLine(data: unknown): ServerFrame {
    if (!isRecord(data)) return { kind: "ignored" };
    const messageUuid = stringOrNull(data.message_uuid);
    if (!messageUuid) return { kind: "ignored" };
    const lineId = messageUuid.toLowerCase();
    if (this.takenLineIds.has(lineId)) return { kind: "chatLine", messageUuid, repeated: true };
    const text = typeof data.text === "string" ? data.text : null;
    if ((data.speaker === "user" || data.speaker === "assistant") && text !== null) {
      this.takenLineIds.add(lineId);
    }
    if (data.speaker === "user" && text !== null) {
      const turnId = this.userTurnId ?? messageUuid;
      this.userTurnId = null;
      return {
        kind: "chatLine",
        messageUuid,
        signal: {
          kind: "speech",
          speaker: "user",
          turnId,
          text,
          final: true,
          lineId: messageUuid,
        },
      };
    }
    if (data.speaker === "assistant" && text !== null) {
      if (this.modelTurn?.id === messageUuid) this.modelTurn = null;
      return {
        kind: "chatLine",
        messageUuid,
        signal: { kind: "speech", speaker: "model", turnId: messageUuid, text, final: true },
      };
    }
    return { kind: "chatLine", messageUuid };
  }

  private readMessageSse(event: unknown): ServerFrame {
    if (!isTypedMessage(event)) return { kind: "ignored" };
    const data = isRecord(event.data) ? event.data : null;
    if (event.type === "message_start") {
      const message = data && isRecord(data.message) ? data.message : null;
      const id = message ? (stringOrNull(message.uuid) ?? stringOrNull(message.id)) : null;
      if (id) {
        const replaced =
          this.modelTurn !== null && this.modelTurn.id !== id && this.modelTurn.text.length > 0;
        this.modelTurn = { id, text: "" };
        if (replaced) return { kind: "signal", signal: { kind: "playbackEnded" } };
      }
      return { kind: "ignored" };
    }
    if (event.type === "content_block_delta") {
      const delta = data && isRecord(data.delta) ? data.delta : null;
      const piece = delta && typeof delta.text === "string" ? delta.text : null;
      if (piece === null || this.modelTurn === null) return { kind: "ignored" };
      this.modelTurn.text += piece;
      return {
        kind: "signal",
        signal: {
          kind: "speech",
          speaker: "model",
          turnId: this.modelTurn.id,
          text: this.modelTurn.text,
          final: false,
        },
      };
    }
    if (event.type === "message_limit") {
      const limit = data && isRecord(data.message_limit) ? data.message_limit : data;
      if (!limit) return { kind: "ignored" };
      const status = stringOrNull(limit.status) ?? stringOrNull(limit.type) ?? "reached";
      return {
        kind: "signal",
        signal: {
          kind: "usage",
          usage: {
            audioMilliseconds: 0,
            limit: {
              status,
              resetSeconds: parseResetSeconds(limit, this.now),
              ...(LIMIT_STATUSES_NOT_REACHED.includes(status) ? {} : { reached: true as const }),
            },
          },
        },
      };
    }
    return { kind: "ignored" };
  }

  private readTurnId(frame: Record<string, unknown>): string | null {
    return (
      stringOrNull(frame.turn_id) ??
      (isRecord(frame.data) ? stringOrNull(frame.data.turn_id) : null)
    );
  }

  private readError(data: unknown): ServerFrame {
    const body = isRecord(data) ? data : {};
    return {
      kind: "error",
      errorType: stringOrNull(body.type),
      code: stringOrNull(body.error_code),
      message: stringOrNull(body.message) ?? stringOrNull(body.description),
    };
  }
}
