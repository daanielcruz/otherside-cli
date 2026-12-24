import type { AudioPacket, OutgoingAudioFormat } from "./format.ts";

/**
 * What the call is doing: opening, waiting for the user (or hearing them), the model's reply
 * begun but not yet heard, its audio playing, or over. Work the session runs is not a state.
 */
export const CONVERSATION_STATES = [
  "connecting",
  "listening",
  "thinking",
  "speaking",
  "ended",
] as const;
export type ConversationState = (typeof CONVERSATION_STATES)[number];

/** Who leads beside a screen reader: the model is heard and not printed, or printed and silent. */
export const CONVERSATION_LEADS = ["voice", "text"] as const;
export type ConversationLead = (typeof CONVERSATION_LEADS)[number];

export type ConversationSpeaker = "user" | "model";

/** The voice model asks the session to do something it cannot answer itself. */
export interface WorkRequest {
  id: string;
  text: string;
  /** The user's own words as recorded, for a session model that can listen to them. */
  speech?: readonly SpeechClip[];
  /** The provider's ids of the user's finished lines this request was made from. */
  fromLines?: readonly string[];
}

export interface SpeechClip {
  mediaType: "audio/wav";
  data: Uint8Array;
  durationSeconds: number;
}

/** One visible move of the session's work on a request, for a provider that reports them. */
export type WorkStep =
  /** The request is in the session as a user message. */
  | { kind: "accepted" }
  /** The model began a message. */
  | { kind: "composing" }
  /** The message the model was composing, with the tools it asked for so far. */
  | { kind: "message"; text: string; tools: readonly string[] }
  | { kind: "tool"; id: string; name: string; input: unknown; title: string; done: boolean };

/** Why the session closes a request with nothing for the voice to say. */
export const SILENCE_REASONS = ["nothing to add"] as const;
export type SilenceReason = (typeof SILENCE_REASONS)[number];

/**
 * Replies to one request. Progress is a sentence the voice may speak while the request stays
 * open, such as a permission waiting on screen. A step is one move of the session's model on
 * the turn that carries the request. The final reply closes the request with the outcome:
 * `failed` when the work ended without one. Silent closes it with nothing to say.
 */
export type WorkReply =
  | { kind: "progress"; text: string }
  | { kind: "step"; step: WorkStep }
  | { kind: "joinedOthersWork" }
  | { kind: "final"; text: string; failed?: true }
  | { kind: "silent"; reason: SilenceReason };

/**
 * What the session did that no work request of the voice covers, told as it happens: a
 * message the user typed, as its text alone; each move of the session's model on that
 * turn and its answer; and whether the session's model is working, for every turn. The turn
 * a request opens or joins is reported through that request's replies, not here.
 */
export type SessionNews =
  | { kind: "message"; text: string }
  | { kind: "step"; step: WorkStep }
  /** The last text of the turn, or why the turn ended without one when `failed`. */
  | { kind: "answer"; text: string; failed?: true }
  | { kind: "activity"; running: boolean };

export interface ConversationUsage {
  audioMilliseconds: number;
  /**
   * Set once the provider reports a limit state, as it names it. `reached` is set when the
   * account can say nothing more until the limit resets.
   */
  limit: { status: string; resetSeconds: number | null; reached?: true } | null;
}

export type IncomingAudio =
  | { encoding: "opus"; packet: AudioPacket }
  | { encoding: "pcm16"; pcm: Uint8Array; sampleRate: number };

/** One line of a provider's own account of a call; times in milliseconds since the epoch. */
export type SpokenChatLine =
  | { speaker: ConversationSpeaker; text: string; at: number; interrupted?: true }
  /** The moment the voice model handed work over to the session. */
  | { speaker: "work"; at: number };

/** What was said in a call, in order, as the provider kept it and sent it at the call's close. */
export interface SpokenChat {
  startedAt: number;
  stoppedAt: number;
  lines: SpokenChatLine[];
}

/** What a provider's call reports, in the provider-neutral vocabulary. */
export type CallSignal =
  /** A turn's words: `text` is everything said in the turn so far, never one piece of it. */
  | {
      kind: "speech";
      speaker: ConversationSpeaker;
      turnId: string;
      text: string;
      final: boolean;
      /** The provider's id of a finished line, when it names its lines. */
      lineId?: string;
    }
  | { kind: "work"; request: WorkRequest }
  /** The voice model asks for the work it handed over to stop, or named requests only. */
  | { kind: "cancelWork"; requestIds?: readonly string[] }
  /** The provider cut the model's reply because the user spoke over it. */
  | { kind: "interrupted" }
  /** The provider dropped the reply in progress on a passing error; the call is listening again. */
  | { kind: "replyDropped" }
  /** The provider finished sending audio for the current reply. */
  | { kind: "playbackEnded" }
  | { kind: "usage"; usage: ConversationUsage }
  /** The provider's account of the call, which may arrive while the call closes. */
  | { kind: "chat"; chat: SpokenChat };

export interface CallListener {
  onAudio(audio: IncomingAudio): void;
  onSignal(signal: CallSignal): void;
  /** The call ended on the provider's side; the sentence says why in plain words. */
  onClosed(reason: string): void;
  /** Resolves once queued playback audio has drained from the speaker. */
  playbackDrained?(): Promise<void>;
}

/** One live call with a voice model. */
export interface ConversationCall {
  /** One microphone frame in the provider's outgoing format. */
  sendAudio(frame: Uint8Array): void;
  answerWork(requestId: string, reply: WorkReply): void;
  /** What the session did beside the voice's own requests; absent for a call told nothing. */
  reportSession?(news: SessionNews): void;
  /** One of the provider's declared speeds; absent when it declares none. */
  setSpeed?(speed: number): void;
  close(): Promise<void>;
}

export interface ConversationProvider {
  readonly label: string;
  /**
   * The provider says when it cut the model for the user (an `interrupted` signal), so the
   * user's words forming while the model speaks cut nothing by themselves.
   */
  readonly reportsInterruptions?: boolean;
  /** How the provider takes microphone audio. */
  readonly outgoing: OutgoingAudioFormat;
  /**
   * Opens the call and resolves once audio can flow both ways. A refusal rejects with a
   * `ConversationRefusal`, whose message is the sentence shown to the user.
   */
  open(listener: CallListener, signal: AbortSignal): Promise<ConversationCall>;
}

/** A provider refused the call or failed to open it; the message is meant for the user. */
export class ConversationRefusal extends Error {
  override readonly name = "ConversationRefusal";
}

/** Why a work request's `cancel` was aborted: the voice model withdrew it, or the conversation ended. */
export const WORK_WITHDRAWN = "withdrawn";
export const WORK_OUTLIVED = "conversationEnded";
export type WorkCancelReason = typeof WORK_WITHDRAWN | typeof WORK_OUTLIVED;

/**
 * Runs a work request as the session's own work, reporting progress and the reply. Aborting
 * `cancel` stops the work, its reason a `WorkCancelReason`; the final reply still closes the
 * request.
 */
export interface WorkDelegate {
  run(request: WorkRequest, reply: (answer: WorkReply) => void, cancel: AbortSignal): Promise<void>;
}

/**
 * Who ended a conversation: the user, the provider refusing the call, the call or its media
 * dropping, or the devices failing to open.
 */
export type ConversationEndCause = "stopped" | "refused" | "lost" | "devices";

export type ConversationEvent =
  | { kind: "state"; state: ConversationState }
  | { kind: "microphone"; open: boolean; muted: boolean }
  | { kind: "lead"; lead: ConversationLead }
  | {
      kind: "transcript";
      speaker: ConversationSpeaker;
      turnId: string;
      text: string;
      final: boolean;
      /** A finished model turn the user cut short. */
      interrupted?: true;
      /** The provider's id of a finished line, when it names its lines. */
      lineId?: string;
    }
  | { kind: "work"; request: WorkRequest }
  /** A work request the voice handed over has been answered or given up. */
  | { kind: "workSettled"; requestId: string }
  | { kind: "usage"; usage: ConversationUsage }
  /** `devices`: about the microphone or speaker the call runs on. */
  | { kind: "notice"; message: string; devices?: true }
  | { kind: "ended"; reason: string; cause: ConversationEndCause };
