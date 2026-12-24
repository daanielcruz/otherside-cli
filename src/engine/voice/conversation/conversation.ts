import { errorMessage } from "@/kernel/std/errno.ts";
import type { AudioDevice, AudioDirection } from "@/kernel/std/types/audio-device.ts";
import type { DuplexMode } from "@/kernel/std/types/voice-duplex.ts";
import {
  type CallPlaybackSetup,
  type ConversationAudio,
  type ConversationDevices,
  type ConversationLevels,
  type DeviceFallbackCause,
  type PlaybackTap,
  type ReplyPlaybackStats,
  startConversationAudio,
} from "./audio.ts";
import type { AudioComponent } from "./component.ts";
import {
  type CallSignal,
  type ConversationCall,
  type ConversationEndCause,
  type ConversationEvent,
  type ConversationLead,
  type ConversationProvider,
  ConversationRefusal,
  type ConversationState,
  type IncomingAudio,
  type SessionNews,
  type SpokenChat,
  WORK_OUTLIVED,
  WORK_WITHDRAWN,
  type WorkCancelReason,
  type WorkDelegate,
  type WorkRequest,
} from "./contract.ts";
import type { DuplexState } from "./duplex.ts";
import type { ReplyPlaybackDetail } from "./playback-trace.ts";

export const CONVERSATION_ENDED = "The conversation ended.";

/** The call's end when the audio process that held its devices ended or hung. */
export function audioLostReason(message: string): string {
  return `The microphone and speaker stopped: ${message}.`;
}

export interface ConversationOptions {
  component: AudioComponent;
  provider: ConversationProvider;
  delegate: WorkDelegate;
  duplex?: DuplexMode;
  /** Local playback speed multiplier when the provider does not apply speed natively. */
  playbackSpeed?: number;
  devices?: ConversationDevices;
  onEvent(event: ConversationEvent): void;
  now?: () => number;
  /** Where each reply's playout counts and detail go. */
  reportPlayback?: (stats: ReplyPlaybackStats, detail: ReplyPlaybackDetail) => void;
  /** Where the call's audio setup goes, once its first audio arrives. */
  reportCall?: (call: CallPlaybackSetup) => void;
  /** Opens the tap that keeps the audio the speaker is given. */
  openPlaybackTap?: (output: { sampleRate: number; startedAt: string }) => PlaybackTap | null;
}

export interface Conversation {
  state(): ConversationState;
  /** Whether a work request the voice handed over is still being done. */
  workPending(): boolean;
  lead(): ConversationLead;
  muted(): boolean;
  /** Whether the microphone is open at the device right now. */
  microphoneOpen(): boolean;
  /** When the call went live; null while connecting. */
  startedAt(): number | null;
  /** The level of whoever is heard: the model while it plays, else the microphone. 0 to 1. */
  level(): number;
  /** Each voice measured apart; both 0 while connecting, after the end, and the microphone while muted. */
  levels(): ConversationLevels;
  duplex(): DuplexState | null;
  setMuted(muted: boolean): void;
  setLead(lead: ConversationLead): void;
  /** Asks the call for one of its provider's speeds, now or as soon as it is live. */
  setSpeed(speed: number): void;
  /**
   * Moves the microphone and speaker to `devices` while the call goes on; resolves once audio
   * runs on the devices it ends up on. Nothing is sent to the provider.
   */
  switchDevices(devices: ConversationDevices): Promise<void>;
  /**
   * The speed replies are played at here, from the next reply on; undefined plays them as they
   * come. Only for a provider that does not apply speed itself: nothing is sent to it.
   */
  setPlaybackSpeed(speed: number | undefined): void;
  /** Stops the model speaking at once; it is heard again from its next turn. */
  silence(): void;
  /** Tells the call what the session did beside the voice's requests, while it is live. */
  reportSession(news: SessionNews): void;
  /** Ends the conversation: microphone and speaker are released before this returns. */
  stop(reason?: string): Promise<void>;
  /** Resolves when the conversation has ended, whoever ended it. */
  readonly ended: Promise<string>;
  /**
   * Resolves once the microphone and speaker are open in the audio process, or once the
   * conversation has ended without them.
   */
  readonly devicesSettled: Promise<void>;
  /** Resolves once the call has closed, with the provider's account of it if it sent one. */
  readonly closed: Promise<SpokenChat | null>;
}

class LiveConversation implements Conversation {
  readonly ended: Promise<string>;
  readonly closed: Promise<SpokenChat | null>;
  private readonly settling = Promise.withResolvers<void>();
  readonly devicesSettled = this.settling.promise;
  private readonly closing = Promise.withResolvers<SpokenChat | null>();
  private providerChat: SpokenChat | null = null;
  private stateValue: ConversationState = "connecting";
  private leadValue: ConversationLead = "voice";
  private mutedValue = false;
  private captureReady = false;
  private audio: ConversationAudio | null = null;
  private call: ConversationCall | null = null;
  private readonly abort = new AbortController();
  private startedAtValue: number | null = null;
  private speedValue: number | null = null;
  /** The model turn being spoken, or the one an interruption cut. */
  private modelTurn: { id: string; open: boolean } | null = null;
  private interruptedTurn: string | null = null;
  private readonly pendingWork = new Map<string, AbortController>();
  /** The finished lines since the last work request, which carries them as past context. */
  private finish: (reason: string) => void = () => {};
  private endedValue = false;

  constructor(private readonly options: ConversationOptions) {
    this.ended = new Promise((resolve) => {
      this.finish = resolve;
    });
    this.closed = this.closing.promise;
  }

  async start(): Promise<void> {
    this.emit({ kind: "state", state: "connecting" });
    try {
      const audio = await startConversationAudio(this.options.component, {
        outgoing: this.options.provider.outgoing,
        ...(this.options.duplex ? { duplex: this.options.duplex } : {}),
        ...(this.options.playbackSpeed !== undefined
          ? { playbackSpeed: this.options.playbackSpeed }
          : {}),
        ...(this.options.devices ? { devices: this.options.devices } : {}),
        send: (frame) => this.call?.sendAudio(frame),
        onDeviceFallback: (direction, device, cause) =>
          this.emit({
            kind: "notice",
            message: fallbackNotice(direction, device, cause),
            devices: true,
          }),
        onError: (message) => this.emit({ kind: "notice", message }),
        onLost: (message) => void this.end(audioLostReason(message), "devices"),
        onSpeechChange: () => this.syncState(),
        onCaptureChange: (ready) => {
          this.captureReady = ready;
          if (!this.mutedValue) this.reportMicrophone();
        },
        ...(this.options.now ? { now: this.options.now } : {}),
        ...(this.options.reportPlayback ? { reportPlayback: this.options.reportPlayback } : {}),
        ...(this.options.reportCall ? { reportCall: this.options.reportCall } : {}),
        ...(this.options.openPlaybackTap ? { openPlaybackTap: this.options.openPlaybackTap } : {}),
      });
      if (this.endedValue) {
        await audio.close();
        return;
      }
      this.audio = audio;
      this.settling.resolve();
    } catch (error) {
      if (this.endedValue) return;
      await this.end(
        `The microphone or speaker could not be opened: ${errorMessage(error)}.`,
        "devices",
      );
      return;
    }
    try {
      const call = await this.options.provider.open(
        {
          onAudio: (audio) => this.receiveAudio(audio),
          onSignal: (signal) => this.receiveSignal(signal),
          onClosed: (reason) => void this.end(reason, "lost"),
          playbackDrained: () => this.playbackDrained(),
        },
        this.abort.signal,
      );
      if (this.endedValue) {
        await call.close();
        return;
      }
      this.call = call;
      if (this.speedValue !== null) call.setSpeed?.(this.speedValue);
    } catch (error) {
      if (this.endedValue) return;
      const reason =
        error instanceof ConversationRefusal
          ? error.message
          : `${this.options.provider.label} voice could not start: ${errorMessage(error)}`;
      await this.end(reason, "refused");
      return;
    }
    this.startedAtValue = (this.options.now ?? Date.now)();
    this.syncMicrophone();
  }

  state(): ConversationState {
    return this.stateValue;
  }

  workPending(): boolean {
    return this.pendingWork.size > 0;
  }

  lead(): ConversationLead {
    return this.leadValue;
  }

  muted(): boolean {
    return this.mutedValue;
  }

  microphoneOpen(): boolean {
    return this.captureReady && !this.endedValue && !this.mutedValue;
  }

  startedAt(): number | null {
    return this.startedAtValue;
  }

  levels(): ConversationLevels {
    if (!this.audio || this.endedValue) return { microphone: 0, output: 0 };
    return this.audio.levels();
  }

  level(): number {
    if (!this.audio || this.endedValue) return 0;
    if (this.audio.isPlaying()) return this.audio.playbackLevel();
    return this.microphoneOpen() ? this.audio.inputLevel() : 0;
  }

  duplex(): DuplexState | null {
    return this.audio?.duplex ?? null;
  }

  setMuted(muted: boolean): void {
    if (this.endedValue || this.mutedValue === muted) return;
    this.mutedValue = muted;
    this.syncMicrophone();
  }

  setLead(lead: ConversationLead): void {
    if (this.endedValue || this.leadValue === lead) return;
    this.leadValue = lead;
    if (lead === "text") {
      this.audio?.dropPlayback();
      this.syncState();
    } else if (this.interruptedTurn === null) {
      this.audio?.acceptPlayback();
    }
    this.emit({ kind: "lead", lead });
  }

  setSpeed(speed: number): void {
    if (this.endedValue || this.speedValue === speed) return;
    this.speedValue = speed;
    this.call?.setSpeed?.(speed);
  }

  switchDevices(devices: ConversationDevices): Promise<void> {
    if (this.endedValue || !this.audio) return Promise.resolve();
    return this.audio.switchDevices(devices);
  }

  setPlaybackSpeed(speed: number | undefined): void {
    if (!this.endedValue) this.audio?.setPlaybackSpeed(speed);
  }

  silence(): void {
    if (this.endedValue) return;
    this.interrupt();
    this.syncState();
  }

  reportSession(news: SessionNews): void {
    if (!this.endedValue) this.call?.reportSession?.(news);
  }

  async stop(reason = CONVERSATION_ENDED): Promise<void> {
    await this.end(reason, "stopped");
  }

  private async end(reason: string, cause: ConversationEndCause): Promise<void> {
    if (this.endedValue) return;
    this.endedValue = true;
    this.settling.resolve();
    this.abort.abort();
    this.cancelWork(WORK_OUTLIVED);
    const released = this.audio?.close();
    this.emit({ kind: "microphone", open: false, muted: this.mutedValue });
    this.stateValue = "ended";
    this.emit({ kind: "state", state: "ended" });
    this.emit({ kind: "ended", reason, cause });
    this.finish(reason);
    const call = this.call;
    this.call = null;
    await Promise.all([call?.close().catch(() => {}), released]);
    this.closing.resolve(this.providerChat);
  }

  private receiveAudio(audio: IncomingAudio): void {
    if (this.endedValue || !this.audio) return;
    if (audio.encoding === "opus") this.audio.receiveOpus(audio.packet);
    else this.audio.receivePcm16(audio.pcm, audio.sampleRate);
  }

  private playbackDrained(): Promise<void> {
    if (this.endedValue || !this.audio) return Promise.resolve();
    return this.audio.whenPlaybackDrained();
  }

  private receiveSignal(signal: CallSignal): void {
    if (signal.kind === "chat") {
      this.providerChat = signal.chat;
      return;
    }
    if (this.endedValue) return;
    if (signal.kind === "speech") this.receiveSpeech(signal);
    else if (signal.kind === "work") this.receiveWork(signal.request);
    else if (signal.kind === "cancelWork") this.cancelWork(WORK_WITHDRAWN, signal.requestIds);
    else if (signal.kind === "interrupted" || signal.kind === "replyDropped") this.silence();
    else if (signal.kind === "playbackEnded") this.endModelTurn();
    else this.emit({ kind: "usage", usage: signal.usage });
  }

  private endModelTurn(): void {
    if (!this.modelTurn?.open) return;
    this.modelTurn.open = false;
    this.syncState();
  }

  private receiveSpeech(signal: Extract<CallSignal, { kind: "speech" }>): void {
    if (signal.speaker === "user") {
      const cuts = !this.options.provider.reportsInterruptions;
      if (cuts && !signal.final && this.modelSpeaking()) this.interrupt();
    } else if (this.modelTurn?.id !== signal.turnId) {
      this.modelTurn = { id: signal.turnId, open: !signal.final };
      if (this.interruptedTurn !== signal.turnId) {
        this.interruptedTurn = null;
        if (this.leadValue === "voice") this.audio?.acceptPlayback();
      }
    } else if (signal.final) {
      this.modelTurn.open = false;
    }
    const interrupted =
      signal.final && signal.speaker === "model" && this.interruptedTurn === signal.turnId;
    this.emit({
      kind: "transcript",
      speaker: signal.speaker,
      turnId: signal.turnId,
      text: signal.text,
      final: signal.final,
      ...(interrupted ? { interrupted: true as const } : {}),
      ...(signal.lineId !== undefined ? { lineId: signal.lineId } : {}),
    });
    this.syncState();
  }

  /**
   * The model's turn is open until the provider says its audio ended. Queued playback alone
   * is not the model speaking: media can arrive before the turn that carries it is announced.
   */
  private modelSpeaking(): boolean {
    return this.modelTurn?.open === true;
  }

  private interrupt(): void {
    this.audio?.dropPlayback();
    this.interruptedTurn = this.modelTurn?.id ?? "";
    if (this.modelTurn) this.modelTurn.open = false;
  }

  private receiveWork(request: WorkRequest): void {
    const cancel = new AbortController();
    this.pendingWork.set(request.id, cancel);
    this.emit({ kind: "work", request });
    void this.options.delegate
      .run(
        request,
        (reply) => {
          if (!this.endedValue) this.call?.answerWork(request.id, reply);
        },
        cancel.signal,
      )
      .catch((error) => {
        if (!this.endedValue) {
          this.call?.answerWork(request.id, {
            kind: "final",
            text: `The work could not be done: ${errorMessage(error)}`,
            failed: true,
          });
        }
      })
      .finally(() => {
        this.pendingWork.delete(request.id);
        if (!this.endedValue) this.emit({ kind: "workSettled", requestId: request.id });
      });
  }

  private cancelWork(reason: WorkCancelReason, requestIds?: readonly string[]): void {
    if (requestIds === undefined) {
      for (const cancel of this.pendingWork.values()) cancel.abort(reason);
      return;
    }
    for (const id of requestIds) this.pendingWork.get(id)?.abort(reason);
  }

  private syncMicrophone(): void {
    if (!this.audio || this.call === null || this.endedValue) return;
    if (this.mutedValue) this.audio.closeMicrophone();
    else this.audio.openMicrophone();
    this.reportMicrophone();
  }

  private reportMicrophone(): void {
    this.emit({ kind: "microphone", open: this.microphoneOpen(), muted: this.mutedValue });
    this.syncState();
  }

  private syncState(): void {
    if (this.endedValue || this.call === null) return;
    const next: ConversationState = this.audio?.isSpeaking()
      ? "speaking"
      : this.modelTurn?.open === true
        ? "thinking"
        : this.captureReady || this.mutedValue
          ? "listening"
          : "connecting";
    if (next === this.stateValue) return;
    this.stateValue = next;
    this.emit({ kind: "state", state: next });
  }

  private emit(event: ConversationEvent): void {
    this.options.onEvent(event);
  }
}

function fallbackNotice(
  direction: AudioDirection,
  device: AudioDevice,
  cause: DeviceFallbackCause,
): string {
  const role = direction === "input" ? "microphone" : "speaker";
  if (cause === "refused") return `The new ${role} could not be opened; staying on ${device.name}.`;
  return `The ${role} went away; using ${device.name}.`;
}

/**
 * Opens the speaker, then the provider's call, then the microphone. Model speech plays
 * from the call; a user speaking over it stops playback at once. Work the voice model asks
 * for goes to `delegate`, and its replies go back to the call.
 */
export function startConversation(options: ConversationOptions): Conversation {
  const conversation = new LiveConversation(options);
  void conversation.start();
  return conversation;
}
