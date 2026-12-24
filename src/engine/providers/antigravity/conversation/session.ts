import type { KeptHttp2Connection } from "@/engine/transport/http2-kept-connection.ts";
import {
  type CallListener,
  type ConversationCall,
  ConversationRefusal,
  type SessionNews,
  type SpeechClip,
  type SpokenChat,
  type SpokenChatLine,
  type WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import { type GrpcStream, openGrpcStream, type StreamEnd, streamEndedWell } from "./stream.ts";
import { SpeechTranscriber } from "./transcriber.ts";
import { AgentTunnel, type HistoryLine } from "./tunnel.ts";
import type { ModelCatalog, WorkMessage } from "./tunnel-wire.ts";
import {
  type FailureReason,
  MICROPHONE_SAMPLE_RATE,
  microphoneMessage,
  readServerMessage,
  settingsMessage,
  setupMessage,
  tunnelReplyMessage,
  userTranscriptMessage,
  VOICE_SAMPLE_RATE,
  VOICE_STREAM_PATH,
  type VoiceServerMessage,
  type VoiceSetup,
} from "./wire.ts";

export const MICROPHONE_FRAME_MILLISECONDS = 20;
const MICROPHONE_FRAME_BYTES = (MICROPHONE_SAMPLE_RATE * 2 * MICROPHONE_FRAME_MILLISECONDS) / 1000;
/** How long after the last heard frame the microphone stream is filled with silence. */
const MICROPHONE_GAP_LIMIT_MILLISECONDS = 60;
const VOICE_BYTES_PER_MILLISECOND = (VOICE_SAMPLE_RATE * 2) / 1000;
/** How long after a reply's sound would end it is taken as spoken in full. */
const REPLY_TAIL_MILLISECONDS = 150;
/** How far the audio received may fall short of the reply's last mark and still be whole. */
const REPLY_LENGTH_TOLERANCE_MILLISECONDS = 20;
const LISTENING_TIMEOUT_MILLISECONDS = 15_000;

const SPEECH_MIME_TYPE = "audio/wav";
/** About two minutes of the service's recording format; far inside any request's size limit. */
export const SPEECH_LIMIT_BYTES = 4 * 1024 * 1024;

export const VOICE_HUNG_UP = "The voice ended the conversation.";
export const VOICE_LOST = "The Antigravity voice connection was lost.";
export const VOICE_NOT_LISTENING = "Antigravity voice did not start listening.";
export const REPLY_CUT_MARK = " (cut off)";

const FAILURE_WORDS: Record<FailureReason, string> = {
  FAILURE_REASON_UNSPECIFIED: "Antigravity voice failed.",
  SERVER_UNAVAILABLE: "Antigravity voice is unavailable.",
  THROTTLED: "Antigravity voice is over its limit for now.",
  SETUP_STALLED: "Antigravity voice did not finish starting.",
  CONNECTION_FAILED: "Antigravity voice could not connect.",
  ACCESS_DENIED: "Antigravity voice refused this sign-in.",
  TIMEOUT: "Antigravity voice timed out.",
  OTHER: "Antigravity voice failed.",
  VOICE_STALLED: "The Antigravity voice stopped answering.",
  CONVERSATION_GONE: "Antigravity voice no longer has this conversation.",
};

export interface VoiceSessionOptions {
  origin: string;
  accessToken: string;
  /** The sign-in the voice stream's kept connection belongs to (see `signInName`). */
  signIn: string;
  /** The connection the voice stream opens on, kept between conversations. */
  connection: KeptHttp2Connection;
  setup: VoiceSetup;
  trajectoryId: string;
  catalog: ModelCatalog;
  /** The model of the transcription stream; null runs the conversation without it. */
  transcriptionModel: string | null;
  history(): readonly HistoryLine[];
  listener: CallListener;
  now?: () => number;
}

interface Reply {
  number: number;
  pieces: Array<{ text: string; audioMilliseconds: number }>;
  firstAudioAt: number | null;
  /** Real-time duration of the reply's sound that has arrived. */
  audioMilliseconds: number;
  /** Position reached on the service's 1x `audioMilliseconds` timeline. */
  contentMilliseconds: number;
  /** The furthest point of the reply the service has announced (1x timeline). */
  announcedMilliseconds: number;
  endTimer: ReturnType<typeof setTimeout> | null;
}

function validSpeed(speed: number | undefined): number {
  return typeof speed === "number" && Number.isFinite(speed) && speed > 0 ? speed : 1;
}

/**
 * The recordings of the user's words that came with a request. Together over the limit they
 * are left out and the text stands; a part that is not a wave recording is left out too.
 */
export function speechOf(message: WorkMessage): SpeechClip[] {
  const clips = message.clips.flatMap((clip): SpeechClip[] =>
    clip.mimeType === SPEECH_MIME_TYPE && clip.data.length > 0
      ? [{ mediaType: SPEECH_MIME_TYPE, data: clip.data, durationSeconds: clip.durationSeconds }]
      : [],
  );
  const total = clips.reduce((bytes, clip) => bytes + clip.data.length, 0);
  return total > SPEECH_LIMIT_BYTES ? [] : clips;
}

function isSilent(frame: Uint8Array): boolean {
  return frame.every((byte) => byte === 0);
}

/** Service text as one printable line. */
function plainLine(text: string): string {
  return text.replace(/[\n\r\t]/g, " ").replace(/[\u0000-\u001f\u007f-\u009f]/g, "");
}

/** User speech cleaned of stray leading punctuation and spaces before punctuation from utterance splits. */
export function cleanUserSpeech(text: string): string {
  return plainLine(text)
    .trim()
    .replace(/\s+([,.;:!?])/g, "$1")
    .replace(/^[.,;:!?]+\s+(?=\S)/, "");
}

/** The service's account of the call; a cut reply keeps the part that was heard. */
function spokenChat(chat: Extract<VoiceServerMessage, { kind: "chat" }>): SpokenChat {
  const lines = chat.lines.flatMap((line): SpokenChatLine[] => {
    if (line.role === "ROLE_HANDOFF") return [{ speaker: "work", at: line.time }];
    if (line.role !== "ROLE_USER" && line.role !== "ROLE_VOICE") return [];
    const heard = line.spokenChars === null ? line.text : line.text.slice(0, line.spokenChars);
    const text = plainLine(heard).trim();
    if (text === "") return [];
    return [
      {
        speaker: line.role === "ROLE_USER" ? "user" : "model",
        text,
        at: line.time,
        ...(line.spokenChars === null ? {} : { interrupted: true as const }),
      },
    ];
  });
  return { startedAt: chat.startedAt, stoppedAt: chat.stoppedAt, lines };
}

function endWords(end: StreamEnd): string {
  if (end.kind === "broken") return `${VOICE_LOST} (${end.message})`;
  return end.message === ""
    ? `Antigravity voice ended with status ${end.code}.`
    : `Antigravity voice ended: ${end.message}`;
}

/**
 * One spoken conversation with the voice service: the microphone goes up without a gap
 * (silence when nothing is heard), the voice's audio comes down and plays on arrival, the
 * service's calls are answered from the session, and both sides' words are reported.
 */
export class VoiceSession implements ConversationCall {
  private readonly stream: GrpcStream;
  private readonly tunnel: AgentTunnel;
  private readonly now: () => number;
  private readonly silence = new Uint8Array(MICROPHONE_FRAME_BYTES);
  private readonly filler: ReturnType<typeof setInterval>;
  private transcriber: SpeechTranscriber | null = null;
  private lastHeardAt = Number.NEGATIVE_INFINITY;
  private listening = false;
  private stopping = false;
  private closing = false;
  private ended = false;
  private hungUp = false;
  /** The service last said the user started speaking, and has not said they stopped. */
  private userSpeaking = false;
  private playbackSpeed: number;
  private reply: Reply | null = null;
  private settleListening: { resolve(): void; reject(error: Error): void } | null = null;

  constructor(private readonly options: VoiceSessionOptions) {
    this.now = options.now ?? (() => performance.now());
    this.playbackSpeed = validSpeed(options.setup.playbackSpeed);
    this.tunnel = new AgentTunnel({
      trajectoryId: options.trajectoryId,
      catalog: options.catalog,
      history: options.history,
      send: (reply) => this.stream.send(tunnelReplyMessage(reply)),
      onWork: (id, message) =>
        options.listener.onSignal({
          kind: "work",
          request: { id, text: message.text, speech: speechOf(message) },
        }),
      onCancelWork: () => options.listener.onSignal({ kind: "cancelWork" }),
    });
    // The recogniser's stream opens first, at the same moment as the conversation's.
    this.openTranscriber();
    this.stream = openGrpcStream(
      {
        origin: options.origin,
        accessToken: options.accessToken,
        path: VOICE_STREAM_PATH,
        agent: "product",
        connection: { kind: "kept", connection: options.connection, signIn: options.signIn },
      },
      {
        onMessage: (message) => this.receive(readServerMessage(message)),
        onEnd: (end) => this.streamEnded(end),
      },
    );
    this.stream.send(setupMessage(options.setup));
    this.fillSilence();
    this.filler = setInterval(() => this.fillSilence(), MICROPHONE_FRAME_MILLISECONDS);
  }

  /** Resolves when the service listens; a refusal rejects with the service's words. */
  untilListening(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => refuse(new ConversationRefusal(VOICE_NOT_LISTENING)),
        LISTENING_TIMEOUT_MILLISECONDS,
      );
      const settle = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        this.settleListening = null;
      };
      const refuse = (error: Error): void => {
        settle();
        this.ended = true;
        this.shutDown();
        this.stream.reset();
        reject(error);
      };
      const onAbort = (): void => refuse(new Error("aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
      this.settleListening = {
        resolve: () => {
          settle();
          resolve();
        },
        reject: refuse,
      };
      if (this.listening) this.settleListening.resolve();
    });
  }

  sendAudio(frame: Uint8Array): void {
    if (this.closing || this.ended) return;
    this.lastHeardAt = this.now();
    this.stream.send(microphoneMessage(frame));
    if (this.listening && !isSilent(frame)) this.transcriber?.hear(frame);
  }

  answerWork(requestId: string, reply: WorkReply): void {
    if (!this.closing && !this.ended) this.tunnel.workReply(requestId, reply);
  }

  reportSession(news: SessionNews): void {
    if (!this.closing && !this.ended) this.tunnel.reportSession(news);
  }

  setSpeed(speed: number): void {
    if (this.closing || this.ended) return;
    this.playbackSpeed = validSpeed(speed);
    this.stream.send(settingsMessage({ playbackSpeed: speed }));
  }

  /** A hang-up cancels the call at once; the service sends no summary for it. */
  async close(): Promise<void> {
    if (this.closing || this.ended) return;
    this.closing = true;
    this.finishReply(true);
    this.shutDown();
    this.stream.reset();
  }

  private shutDown(): void {
    clearInterval(this.filler);
    if (this.reply?.endTimer) clearTimeout(this.reply.endTimer);
    this.reply = null;
    this.transcriber?.close();
    this.transcriber = null;
  }

  /** One silent frame per tick while no heard frame is arriving. */
  private fillSilence(): void {
    if (this.now() - this.lastHeardAt >= MICROPHONE_GAP_LIMIT_MILLISECONDS) {
      this.stream.send(microphoneMessage(this.silence));
    }
  }

  private receive(message: VoiceServerMessage): void {
    if (this.ended) return;
    switch (message.kind) {
      case "audio":
        this.receiveAudio(message.pcm);
        return;
      case "status":
        this.receiveStatus(message);
        return;
      case "call":
        this.tunnel.handle(message.call);
        if (this.stopping && !this.tunnel.subscribed && !this.closing) this.stream.halfClose();
        return;
      case "voiceTranscript":
        this.receiveVoiceWords(message.reply, message.text, message.audioMilliseconds);
        return;
      case "userSpeech":
        // Interim text is the utterance so far as the service shows it; the final one closes it.
        if (!message.interim) {
          this.finishReply(false);
          // The service can close a turn the user has already resumed; ending the recogniser's
          // turn then cuts a word in two, and it is heard twice.
          if (!this.userSpeaking) this.transcriber?.endUtterance();
        }
        this.options.listener.onSignal({
          kind: "speech",
          speaker: "user",
          turnId: `utterance-${message.utterance}`,
          text: cleanUserSpeech(message.text),
          final: !message.interim,
        });
        return;
      case "audioTiming":
        this.announce(message.reply, message.audioMilliseconds, message.playbackSpeed);
        return;
      case "chat":
        this.options.listener.onSignal({ kind: "chat", chat: spokenChat(message) });
        return;
      case "clearAudio":
        this.options.listener.onSignal({ kind: "interrupted" });
        this.finishReply(true);
        return;
      case "event":
        if (message.name === "voice_tool_call" && message.attributes.get("tool") === "hang_up") {
          this.hungUp = true;
        }
        if (message.name === "voice_activity") this.hearActivity(message.attributes.get("type"));
        return;
      default:
        return;
    }
  }

  private hearActivity(type: string | undefined): void {
    if (type === "SPEECH_STARTED") this.userSpeaking = true;
    else if (type === "SPEECH_ENDED") this.userSpeaking = false;
  }

  private receiveStatus(status: Extract<VoiceServerMessage, { kind: "status" }>): void {
    if (status.state === "LISTENING") {
      this.listening = true;
      this.settleListening?.resolve();
    } else if (status.state === "STOPPING") {
      this.stopping = true;
    } else if (status.state === "FAILED") {
      this.fail(status.message === "" ? FAILURE_WORDS[status.failure] : plainLine(status.message));
    }
  }

  /** The recogniser runs beside the conversation; without it there is no interim text. */
  private openTranscriber(): void {
    const { origin, accessToken, transcriptionModel } = this.options;
    if (transcriptionModel === null) return;
    this.transcriber = new SpeechTranscriber({ origin, accessToken }, transcriptionModel, {
      onText: (text, final) => this.stream.send(userTranscriptMessage(text, final)),
      onLost: () => {
        this.transcriber = null;
      },
    });
  }

  private receiveAudio(pcm: Buffer): void {
    const reply = this.reply;
    if (reply) {
      reply.firstAudioAt ??= this.now();
      const duration = pcm.length / VOICE_BYTES_PER_MILLISECOND;
      reply.audioMilliseconds += duration;
      reply.contentMilliseconds += duration * this.playbackSpeed;
      if (reply.endTimer) clearTimeout(reply.endTimer);
      reply.endTimer = null;
      // Sound still announced and not yet here means the reply goes on, however late it is.
      const whole =
        reply.contentMilliseconds + REPLY_LENGTH_TOLERANCE_MILLISECONDS >=
        reply.announcedMilliseconds;
      if (whole) {
        const remaining = reply.firstAudioAt + reply.audioMilliseconds - this.now();
        reply.endTimer = setTimeout(
          () => this.finishReply(false),
          Math.max(0, remaining) + REPLY_TAIL_MILLISECONDS,
        );
      }
    }
    this.options.listener.onAudio({ encoding: "pcm16", pcm, sampleRate: VOICE_SAMPLE_RATE });
  }

  private receiveVoiceWords(number: number, text: string, audioMilliseconds: number): void {
    if (this.reply?.number !== number) {
      this.finishReply(false);
      this.reply = {
        number,
        pieces: [],
        firstAudioAt: null,
        audioMilliseconds: 0,
        contentMilliseconds: 0,
        announcedMilliseconds: 0,
        endTimer: null,
      };
    }
    this.announce(number, audioMilliseconds);
    this.reply.pieces.push({ text, audioMilliseconds });
    this.speak(this.reply, this.reply.pieces, false);
  }

  private announce(number: number, audioMilliseconds: number, playbackSpeed?: number): void {
    if (playbackSpeed !== undefined && playbackSpeed > 0) {
      this.playbackSpeed = playbackSpeed;
    }
    const reply = this.reply;
    if (reply?.number !== number) return;
    reply.announcedMilliseconds = Math.max(reply.announcedMilliseconds, audioMilliseconds);
  }

  /** Closes the reply being spoken: in full, or as far as its sound had gone when it was cut. */
  private finishReply(cut: boolean): void {
    const reply = this.reply;
    if (!reply) return;
    this.reply = null;
    if (reply.endTimer) clearTimeout(reply.endTimer);
    if (!cut) {
      this.speak(reply, reply.pieces, true);
      return;
    }
    const played =
      reply.firstAudioAt === null ? 0 : (this.now() - reply.firstAudioAt) * this.playbackSpeed;
    const heard = reply.pieces.filter((piece) => piece.audioMilliseconds <= played);
    this.speak(reply, heard, true, REPLY_CUT_MARK);
  }

  private speak(reply: Reply, pieces: Reply["pieces"], final: boolean, mark = ""): void {
    const text = plainLine(pieces.map((piece) => piece.text).join("")).trim();
    this.options.listener.onSignal({
      kind: "speech",
      speaker: "model",
      turnId: `reply-${reply.number}`,
      text: `${text}${mark}`,
      final,
    });
  }

  private fail(reason: string): void {
    if (this.ended) return;
    this.ended = true;
    this.shutDown();
    this.stream.reset();
    this.report(reason);
  }

  private streamEnded(end: StreamEnd): void {
    if (this.ended) return;
    this.finishReply(false);
    this.ended = true;
    this.shutDown();
    if (this.closing) return;
    this.report(
      streamEndedWell(end) && (this.stopping || this.hungUp) ? VOICE_HUNG_UP : endWords(end),
    );
  }

  /** Before the service listens a failure refuses the call; after, it ends the conversation. */
  private report(reason: string): void {
    if (this.settleListening) this.settleListening.reject(new ConversationRefusal(reason));
    else this.options.listener.onClosed(reason);
  }
}
