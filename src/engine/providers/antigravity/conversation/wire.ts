import {
  boolField,
  boolOf,
  bytesField,
  doubleField,
  doubleOf,
  fieldOf,
  fieldsOf,
  int32Of,
  messageField,
  nestedFields,
  numberOf,
  type ProtoField,
  readFields,
  stringField,
  textOf,
  varintField,
} from "./protobuf.ts";

export const VOICE_STREAM_PATH =
  "/google.gca.aicode.v1alpha.JetskiRemoteAgentProxyService/StreamVoice";

export const VOICE_NAMES = [
  "Fola",
  "Arlo",
  "Cleo",
  "Finn",
  "Gero",
  "Lora",
  "Neno",
  "Olin",
  "Tari",
] as const;
export type VoiceName = (typeof VOICE_NAMES)[number];
export const DEFAULT_VOICE: VoiceName = "Fola";

const VOICE_NAME_SET: ReadonlySet<string> = new Set(VOICE_NAMES);

export function isVoiceName(value: unknown): value is VoiceName {
  return typeof value === "string" && VOICE_NAME_SET.has(value);
}

export function resolveVoiceName(value: unknown): VoiceName {
  return isVoiceName(value) ? value : DEFAULT_VOICE;
}

export const MICROPHONE_SAMPLE_RATE = 16_000;
export const VOICE_SAMPLE_RATE = 24_000;

/** `SessionStatus.State`, indexed by its wire number. */
export const SESSION_STATES = [
  "STATE_UNSPECIFIED",
  "STARTING",
  "LISTENING",
  "RETRYING",
  "STOPPING",
  "FAILED",
] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/** `SessionStatus.FailureReason`, indexed by its wire number. */
export const FAILURE_REASONS = [
  "FAILURE_REASON_UNSPECIFIED",
  "SERVER_UNAVAILABLE",
  "THROTTLED",
  "SETUP_STALLED",
  "CONNECTION_FAILED",
  "ACCESS_DENIED",
  "TIMEOUT",
  "OTHER",
  "VOICE_STALLED",
  "CONVERSATION_GONE",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** `LanguageServerCall.Method`, indexed by its wire number. */
export const TUNNEL_METHODS = [
  "METHOD_UNSPECIFIED",
  "STREAM_AGENT_STATE_UPDATES",
  "SEND_USER_CASCADE_MESSAGE",
  "CANCEL_CASCADE_INVOCATION",
  "HANDLE_CASCADE_USER_INTERACTION",
  "GET_CASCADE_MODEL_CONFIG_DATA",
] as const;
export type TunnelMethod = (typeof TUNNEL_METHODS)[number];

/** `VoiceChatLine.Role`, indexed by its wire number. */
export const CHAT_ROLES = ["ROLE_UNSPECIFIED", "ROLE_USER", "ROLE_VOICE", "ROLE_HANDOFF"] as const;
export type ChatRole = (typeof CHAT_ROLES)[number];

const MODEL_PLACEHOLDER = /^MODEL_PLACEHOLDER_M(\d+)$/;
const MODEL_PLACEHOLDER_BASE = 1000;
const NAMED_MODEL_NUMBERS: Readonly<Record<string, number>> = {
  MODEL_OPENAI_GPT_OSS_120B_MEDIUM: 342,
};

/** The wire number of a model enum name; null for a name this client has no number for. */
export function modelNumber(modelEnum: string): number | null {
  const placeholder = MODEL_PLACEHOLDER.exec(modelEnum);
  if (placeholder) return MODEL_PLACEHOLDER_BASE + Number(placeholder[1]);
  return NAMED_MODEL_NUMBERS[modelEnum] ?? null;
}

const ASR_HINT_TARGET_LANGUAGE = 3;
const ASR_HINT_MODE_APPEND = 1;

export interface VoiceSetup {
  conversationId: string;
  voice: VoiceName;
  /** The session's coding model as its wire number; omitted when it has none. */
  planModel: number | null;
  playbackSpeed: number;
  sendsUserTranscript: boolean;
  speakProgress: boolean;
  /** Predicted spoken language tag sent as an ASR hint when configured. */
  language?: string | undefined;
}

function envelope(field: number, parts: readonly Buffer[]): Buffer {
  return messageField(1, [messageField(field, parts)]);
}

export function setupMessage(setup: VoiceSetup): Buffer {
  return envelope(1, [
    stringField(1, setup.conversationId),
    stringField(2, setup.voice),
    ...(setup.planModel === null ? [] : [varintField(4, setup.planModel)]),
    doubleField(5, setup.playbackSpeed),
    ...(setup.sendsUserTranscript ? [boolField(6, true)] : []),
    ...(setup.speakProgress ? [boolField(12, true)] : []),
    ...(setup.language
      ? [
          messageField(13, [
            varintField(1, ASR_HINT_TARGET_LANGUAGE),
            varintField(2, ASR_HINT_MODE_APPEND),
            stringField(5, setup.language),
          ]),
        ]
      : []),
  ]);
}

export function microphoneMessage(pcm: Uint8Array): Buffer {
  return messageField(1, [bytesField(2, pcm)]);
}

export function settingsMessage(settings: { planModel?: number; playbackSpeed?: number }): Buffer {
  return envelope(3, [
    ...(settings.planModel === undefined ? [] : [varintField(1, settings.planModel)]),
    ...(settings.playbackSpeed === undefined ? [] : [doubleField(2, settings.playbackSpeed)]),
  ]);
}

export function userTranscriptMessage(text: string, final: boolean): Buffer {
  return envelope(5, [stringField(1, text), ...(final ? [boolField(2, true)] : [])]);
}

/** One answer to a call the service made: a response payload, or the call's end. */
export type TunnelReply =
  | { callId: number; response: Uint8Array }
  | { callId: number; end: { code: number; message: string } };

export function tunnelReplyMessage(reply: TunnelReply): Buffer {
  if ("response" in reply) {
    return envelope(4, [varintField(1, reply.callId), bytesField(2, reply.response)]);
  }
  const { code, message } = reply.end;
  return envelope(4, [
    varintField(1, reply.callId),
    messageField(3, [
      ...(code === 0 ? [] : [varintField(1, code)]),
      ...(message === "" ? [] : [stringField(2, message)]),
    ]),
  ]);
}

export interface ChatLine {
  role: ChatRole;
  text: string;
  /** Milliseconds since the epoch. */
  time: number;
  /** Set on a voice line that was cut: how many characters were heard. */
  spokenChars: number | null;
}

export interface TunnelCall {
  callId: number;
  /** A call begins with its method and request; `null` here is the call's cancellation. */
  start: { method: TunnelMethod | null; request: Buffer } | null;
}

export type VoiceServerMessage =
  | { kind: "audio"; pcm: Buffer }
  | {
      kind: "status";
      state: SessionState;
      failure: FailureReason;
      message: string;
      attempt: number;
      maxAttempts: number;
    }
  | { kind: "call"; call: TunnelCall }
  | { kind: "event"; name: string; attributes: ReadonlyMap<string, string> }
  | { kind: "chat"; startedAt: number; stoppedAt: number; lines: ChatLine[] }
  | { kind: "voiceTranscript"; text: string; reply: number; audioMilliseconds: number }
  | { kind: "userSpeech"; text: string; utterance: number; interim: boolean }
  | { kind: "clearAudio" }
  | { kind: "audioTiming"; reply: number; audioMilliseconds: number; playbackSpeed?: number }
  /** A message kind this client does not act on. */
  | { kind: "other"; field: number };

function timestampMilliseconds(fields: readonly ProtoField[]): number {
  return numberOf(fieldOf(fields, 1)) * 1000 + Math.floor(int32Of(fieldOf(fields, 2)) / 1_000_000);
}

function chatLine(field: ProtoField): ChatLine {
  const fields = field.bytes ? readFields(field.bytes) : [];
  const spoken = fieldOf(fields, 4);
  return {
    role: CHAT_ROLES[numberOf(fieldOf(fields, 1))] ?? "ROLE_UNSPECIFIED",
    text: textOf(fieldOf(fields, 2)),
    time: timestampMilliseconds(nestedFields(fields, 3)),
    spokenChars: spoken ? int32Of(spoken) : null,
  };
}

function tunnelCall(fields: readonly ProtoField[]): TunnelCall {
  const callId = numberOf(fieldOf(fields, 1));
  if (fieldOf(fields, 2) === undefined) return { callId, start: null };
  const start = nestedFields(fields, 2);
  return {
    callId,
    start: {
      method: TUNNEL_METHODS[numberOf(fieldOf(start, 1))] ?? null,
      request: fieldOf(start, 2)?.bytes ?? Buffer.alloc(0),
    },
  };
}

function eventAttributes(fields: readonly ProtoField[]): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const entry of fieldsOf(fields, 2)) {
    const pair = entry.bytes ? readFields(entry.bytes) : [];
    attributes.set(textOf(fieldOf(pair, 1)), textOf(fieldOf(pair, 2)));
  }
  return attributes;
}

/** Reads one `StreamVoiceResponse`. Fields this client does not know are skipped. */
export function readServerMessage(buffer: Buffer): VoiceServerMessage {
  const message = nestedFields(readFields(buffer), 1);
  const first = message[0];
  if (!first) return { kind: "other", field: 0 };
  const fields = first.number === 1 || !first.bytes ? [] : readFields(first.bytes);
  switch (first.number) {
    case 1:
      return { kind: "audio", pcm: first.bytes ?? Buffer.alloc(0) };
    case 2:
      return {
        kind: "status",
        state: SESSION_STATES[numberOf(fieldOf(fields, 1))] ?? "STATE_UNSPECIFIED",
        failure: FAILURE_REASONS[numberOf(fieldOf(fields, 2))] ?? "FAILURE_REASON_UNSPECIFIED",
        message: textOf(fieldOf(fields, 3)),
        attempt: int32Of(fieldOf(fields, 4)),
        maxAttempts: int32Of(fieldOf(fields, 5)),
      };
    case 3:
      return { kind: "call", call: tunnelCall(fields) };
    case 4:
      return {
        kind: "event",
        name: textOf(fieldOf(fields, 1)),
        attributes: eventAttributes(fields),
      };
    case 5:
      return {
        kind: "chat",
        startedAt: timestampMilliseconds(nestedFields(fields, 1)),
        stoppedAt: timestampMilliseconds(nestedFields(fields, 2)),
        lines: fieldsOf(fields, 3).map(chatLine),
      };
    case 7:
      return {
        kind: "voiceTranscript",
        text: textOf(fieldOf(fields, 1)),
        reply: int32Of(fieldOf(fields, 2)),
        audioMilliseconds: int32Of(fieldOf(fields, 3)),
      };
    case 8:
      return {
        kind: "userSpeech",
        text: textOf(fieldOf(fields, 1)),
        utterance: int32Of(fieldOf(fields, 2)),
        interim: boolOf(fieldOf(fields, 3)),
      };
    case 9:
      return { kind: "clearAudio" };
    case 10: {
      const playbackSpeed = doubleOf(fieldOf(fields, 3));
      return {
        kind: "audioTiming",
        reply: int32Of(fieldOf(fields, 1)),
        audioMilliseconds: int32Of(fieldOf(fields, 2)),
        ...(playbackSpeed > 0 ? { playbackSpeed } : {}),
      };
    }
    default:
      return { kind: "other", field: first.number };
  }
}
