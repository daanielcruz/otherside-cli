import { decodePcm16, encodePcm16 } from "@/engine/voice/pcm.ts";
import { errorMessage } from "@/kernel/std/errno.ts";
import {
  AUDIO_DIRECTIONS,
  type AudioDevice,
  type AudioDirection,
} from "@/kernel/std/types/audio-device.ts";
import { DEFAULT_DUPLEX_MODE, type DuplexMode } from "@/kernel/std/types/voice-duplex.ts";
import type { AudioComponent, OpusDecoder, OpusEncoder, VoiceIo } from "./component.ts";
import { type DuplexState, EchoGate, resolveDuplex } from "./duplex.ts";
import {
  type AudioPacket,
  FRAME_MILLISECONDS,
  frameSamples,
  OPUS_FRAME_SAMPLES,
  OPUS_SAMPLE_RATE,
  type OutgoingAudioFormat,
} from "./format.ts";
import { FrameAssembler } from "./frames.ts";
import { JitterBuffer, type JitterCounts, sequenceDistance } from "./jitter.ts";
import { PlaybackChain } from "./playback-chain.ts";
import { CallClock, PacketOrder, type ReplyPlaybackDetail, ReplyTrace } from "./playback-trace.ts";
import { Resampler } from "./resample.ts";
import {
  FadeIn,
  joinedSamples,
  MOVED_FADE_IN_MILLISECONDS,
  UnplayedAudio,
} from "./speaker-move.ts";

/** How much of the microphone audio last sent its level covers. */
export const MICROPHONE_LEVEL_MILLISECONDS = 40;
/** A level is five times the RMS, so speech at an ordinary distance spans most of 0 to 1. */
const LEVEL_GAIN = 5;
// A silent Opus frame can still carry one quantization step of PCM16 noise.
const QUIET_PEAK = 1 / 32_767;
const SPEECH_PAUSE_MILLISECONDS = 300;

/** Each voice's loudness, 0 to 1: the microphone as sent to the provider, the model's as played. */
export interface ConversationLevels {
  microphone: number;
  output: number;
}

/** Packets waiting behind a missing one before it is given up as lost. */
export const JITTER_DEPTH_PACKETS = 3;
/** Upper bound when adapting Opus reorder depth to observed reordering or late arrivals. */
export const JITTER_MAX_DEPTH_PACKETS = 8;
/** Audio held before a reply starts playing, so bursty arrival does not empty the speaker. */
export const PLAYOUT_START_MILLISECONDS = 100;
const PLAYOUT_START_PACKETS = Math.ceil(PLAYOUT_START_MILLISECONDS / FRAME_MILLISECONDS);
/** Speaker queue threshold below which a held gap is released before the device can run dry. */
const PLAYOUT_LOW_WATER_FRAMES = 2;
/** How often a playing reply's speaker queue is checked for running dry. */
export const PLAYOUT_CHECK_MILLISECONDS = 10;
/** Silence after which packets still waiting behind a gap are played instead of held. */
export const JITTER_DRAIN_MILLISECONDS = 120;
/** Silence after which a PCM16 reply ends; longer than Opus to accommodate chunked synthesis. */
export const PCM_DRAIN_MILLISECONDS = 500;
/** Poll interval while waiting for queued speaker samples to finish playing. */
export const PLAYBACK_DRAIN_POLL_MILLISECONDS = 20;
/** An Opus packet needs its table-of-contents byte and a frame; anything shorter carries no audio. */
const MIN_OPUS_PAYLOAD_BYTES = 2;
export const PLAYBACK_QUEUE_LIMIT_MILLISECONDS = 30_000;
/**
 * Time a speaker that is being left is given to ramp its cleared queue down to silence before
 * it is released: a few device periods, so it never stops on a sample mid-word.
 */
export const SPEAKER_RELEASE_MILLISECONDS = 40;

/** Device ids from `listDevices`; an omitted one is the system default. */
export interface ConversationDevices {
  input?: string;
  output?: string;
}

/** `lost`: the device in use went away. `refused`: a device asked for mid-call would not open. */
export type DeviceFallbackCause = "lost" | "refused";

export interface ConversationAudioOptions {
  outgoing: OutgoingAudioFormat;
  duplex?: DuplexMode;
  /** Local playback speed multiplier; omitted or 1 bypasses time-scaling entirely. */
  playbackSpeed?: number;
  devices?: ConversationDevices;
  /** The only place microphone audio goes: one encoded frame per call. */
  send(frame: Uint8Array): void;
  /** Audio goes on, or stays, on `device` instead of the one named or in use. */
  onDeviceFallback(
    direction: AudioDirection,
    device: AudioDevice,
    cause: DeviceFallbackCause,
  ): void;
  onError(message: string): void;
  /** The audio process ended or hung: the microphone and speaker are gone for good. */
  onLost(message: string): void;
  onCaptureChange?(ready: boolean): void;
  onSpeechChange?(): void;
  now?: () => number;
  playbackDrainPollMilliseconds?: number;
  /** Runs `check` every `everyMs` while a reply plays; returns how to stop it. */
  playoutTimer?: (check: () => void, everyMs: number) => () => void;
  /** Where each reply's playout counts and detail go; the detail is collected only when given. */
  reportPlayback?: (stats: ReplyPlaybackStats, detail: ReplyPlaybackDetail) => void;
  /** Where the call's audio setup goes, once its first audio arrives. */
  reportCall?: (call: CallPlaybackSetup) => void;
  /** Opens the tap that keeps what the speaker is given; nothing is kept when omitted. */
  openPlaybackTap?: (output: { sampleRate: number; startedAt: string }) => PlaybackTap | null;
}

/** Where and how a call's incoming audio is played. */
export interface CallPlaybackSetup {
  startedAt: string;
  incoming: { encoding: "opus" | "pcm16"; sampleRate: number };
  output: {
    /** The device id the call asked for; null for the system default. */
    requestedId: string | null;
    /** The device that id, or the default, named when the call opened; null when unknown. */
    device: { id: string; name: string } | null;
    sampleRate: number;
  };
  input: { sampleRate: number };
  duplex: DuplexState;
  /** The conversion from the incoming rate to the output's; a pass-through when the rates match. */
  resampler: { sourceRate: number; targetRate: number; passthrough: boolean };
}

/** The samples a call gave its speaker, as the speaker took them. */
export interface PlaybackTap {
  /**
   * `samples` entered the speaker's queue, `afterSilence` when it was empty (nothing had been
   * given for a while, so the speaker played silence before them) and `refused` more were
   * turned away by a full queue.
   */
  pushed(
    samples: Float32Array,
    push: { atMs: number; afterSilence: boolean; refused: number },
  ): void;
  /** What was queued was dropped unplayed. */
  cleared(atMs: number): void;
  /** Settles once everything kept is written. */
  close(): Promise<void>;
}

/** How one reply of a spoken conversation played out: counts and queue depths, never audio. */
export interface ReplyPlaybackStats {
  /** How the reply's playout ended: its packets stopped, playback was dropped, or audio closed. */
  ended: "drained" | "dropped" | "closed";
  packets: number;
  /** From the reply's first packet to the start of its playout. */
  startLatencyMs: number | null;
  /** Times the speaker ran dry and the reply then went on: gaps heard mid-reply. */
  underruns: number;
  /** Missing packets concealed early because the speaker was about to run dry. */
  concealedUnderrun: number;
  /** Missing packets concealed, mid-reply or at its end. */
  concealedLost: number;
  /** Runs of several missing packets skipped at the reply's end. */
  skippedGaps: number;
  late: number;
  duplicate: number;
  minQueuedMs: number | null;
  maxQueuedMs: number | null;
  /** Mid-reply underruns reported by the native playout engine during this reply. */
  nativeUnderruns?: number;
  /** Native playout target in milliseconds at the end of the reply. */
  targetMs?: number;
  /** Last active hardware callback period in samples at the end of the reply. */
  periodSamples?: number;
}

function intervalTimer(check: () => void, everyMs: number): () => void {
  const timer = setInterval(check, everyMs);
  return () => clearInterval(timer);
}

interface ReplyPlayout {
  mode: "opus" | "pcm16";
  trace: ReplyTrace | null;
  firstPacketAt: number;
  startedAt: number | null;
  packets: number;
  underruns: number;
  dry: boolean;
  concealedUnderrun: number;
  minQueued: number | null;
  maxQueued: number | null;
  countsAtStart: JitterCounts;
  nativeUnderrunsAtStart: number | null;
  newestSequence: number | null;
  sawReorder: boolean;
  stopTimer: () => void;
}

export interface ConversationAudioCounts extends JitterCounts {
  /** Samples refused by the full playback queue. */
  overflowed: number;
}

export interface ConversationAudio {
  readonly duplex: DuplexState;
  openMicrophone(): void;
  closeMicrophone(): void;
  receiveOpus(packet: AudioPacket): void;
  receivePcm16(pcm: Uint8Array, sampleRate: number): void;
  /** Silences the speaker at once and ignores incoming audio until `acceptPlayback`. */
  dropPlayback(): void;
  acceptPlayback(): void;
  /** Resolves once the jitter buffer and speaker queue have both drained. */
  whenPlaybackDrained(): Promise<void>;
  isPlaying(): boolean;
  isSpeaking(): boolean;
  playbackLevel(): number;
  /** Level of the last microphone frames heard, 0 to 1; 0 while the microphone is closed. */
  inputLevel(): number;
  /** Each voice measured apart, over what was last sent and what was last played. */
  levels(): ConversationLevels;
  counts(): ConversationAudioCounts;
  /**
   * Moves the microphone and speaker to `devices`, keeping the call: what the speaker had not
   * yet played goes on on the new device. A device that will not open leaves audio where it was,
   * told as a refused fallback. Resolves once audio runs on the devices it ends up on.
   */
  switchDevices(devices: ConversationDevices): Promise<void>;
  /** The local speed replies play at from the next reply on; undefined plays them as they come. */
  setPlaybackSpeed(speed: number | undefined): void;
  /**
   * Silences and stops everything at once; resolves once the microphone and the speaker are
   * released, or the audio process that held them has been ended. Never rejects.
   */
  close(): Promise<void>;
}

function outgoingShape(format: OutgoingAudioFormat): { sampleRate: number; frameSize: number } {
  if (format.encoding === "opus") {
    return { sampleRate: OPUS_SAMPLE_RATE, frameSize: OPUS_FRAME_SAMPLES };
  }
  return {
    sampleRate: format.sampleRate,
    frameSize: frameSamples(format.sampleRate, format.frameMilliseconds),
  };
}

class ConversationAudioPipeline implements ConversationAudio {
  private io: VoiceIo;
  private devices: ConversationDevices;
  private wantedDevices: ConversationDevices;
  private switching: Promise<void> | null = null;
  /** Bumped whenever devices are released or opened, so a released pair's late callbacks are ignored. */
  private ioGeneration = 0;
  private readonly mode: DuplexMode;
  private duplexState: DuplexState;
  private readonly encoder: OpusEncoder | null;
  private readonly decoder: OpusDecoder;
  private readonly gate: EchoGate;
  private readonly outgoingRate: number;
  private outgoingResampler: Resampler;
  private readonly framer: FrameAssembler;
  private readonly sentLevel: SentLevel;
  private readonly jitter = new JitterBuffer(JITTER_DEPTH_PACKETS, PLAYOUT_START_PACKETS);
  private reply: ReplyPlayout | null = null;
  private missingHeldSince: number | null = null;
  private chain: PlaybackChain;
  private playbackSpeed: number | undefined;
  private readonly unplayed = new UnplayedAudio();
  /** While the devices move, what the speaker had not played and what came since wait here. */
  private inTransit: Float32Array[] | null = null;
  private fadeIn: FadeIn | null = null;
  private readonly callClock: CallClock;
  private readonly packetOrder = new PacketOrder();
  private outputDevice: CallPlaybackSetup["output"]["device"];
  private callReported = false;
  private readonly tap: PlaybackTap | null;
  private readonly tapRate: number;
  /** The speaker moved to a device at another rate: what the tap is given is kept at its own. */
  private tapConverter: Resampler | null = null;
  private microphoneWanted = false;
  private openingInput: Promise<void> | null = null;
  private lastInputLevel = 0;
  private quietTail = 0;
  private speaking = false;
  private discarding = false;
  private closed = false;
  private overflowed = 0;
  private drainTimer: ReturnType<typeof setTimeout> | null = null;
  private playbackPollTimer: ReturnType<typeof setTimeout> | null = null;
  private drainWaiters: Array<() => void> = [];
  private readonly playbackDrainPollMs: number;

  /** Built on devices `opening` has opened; the pipeline owns them from here. */
  constructor(
    private readonly component: AudioComponent,
    private readonly options: ConversationAudioOptions,
    opening: DeviceOpening,
  ) {
    this.playbackDrainPollMs =
      options.playbackDrainPollMilliseconds ?? PLAYBACK_DRAIN_POLL_MILLISECONDS;
    this.callClock = new CallClock(() => this.clock());
    this.mode = opening.mode;
    this.devices = { ...options.devices };
    this.wantedDevices = this.devices;
    this.io = opening.io;
    opening.adopt(this);
    this.duplexState = resolveDuplex(this.mode, this.cancelsEcho(this.io));
    const outgoing = outgoingShape(options.outgoing);
    this.outgoingRate = outgoing.sampleRate;
    this.encoder = options.outgoing.encoding === "opus" ? component.createOpusEncoder() : null;
    this.decoder = component.createOpusDecoder();
    this.gate = new EchoGate(options.now ?? (() => performance.now()));
    this.outgoingResampler = new Resampler(this.io.inputRate, outgoing.sampleRate);
    this.framer = new FrameAssembler(outgoing.frameSize);
    this.sentLevel = new SentLevel((outgoing.sampleRate * MICROPHONE_LEVEL_MILLISECONDS) / 1000);
    this.playbackSpeed = options.playbackSpeed;
    this.chain = new PlaybackChain(this.io.outputRate, options.playbackSpeed);
    this.outputDevice = opening.outputDevice;
    this.tapRate = this.io.outputRate;
    this.tap =
      options.openPlaybackTap?.({
        sampleRate: this.io.outputRate,
        startedAt: this.callClock.startedAt,
      }) ?? null;
  }

  get duplex(): DuplexState {
    return this.duplexState;
  }

  private openIo(devices: ConversationDevices): Promise<VoiceIo> {
    this.ioGeneration += 1;
    return openDevices(this.component, {
      devices,
      mode: this.mode,
      generation: this.ioGeneration,
      listener: () => this,
      options: this.options,
    });
  }

  /** Bumped whenever devices are released or opened; a pair opened before answers no more. */
  generation(): number {
    return this.ioGeneration;
  }

  /** The audio process ended or hung: the call cannot go on without its devices. */
  deviceLost(message: string): void {
    if (this.closed) return;
    this.options.onLost(message);
  }

  private cancelsEcho(io: VoiceIo): boolean {
    return this.mode === "full" && io.echoCancellation;
  }

  openMicrophone(): void {
    if (this.closed || this.microphoneWanted) return;
    this.microphoneWanted = true;
    if (!this.isMoving()) void this.startInput();
  }

  private async startInput(): Promise<void> {
    const opening = this.io.openInput();
    this.openingInput = opening;
    try {
      await opening;
    } catch (error) {
      if (this.openingInput === opening) this.deviceLost(errorMessage(error));
      return;
    }
    if (this.openingInput === opening) {
      this.duplexState = resolveDuplex(this.mode, this.cancelsEcho(this.io));
      this.options.onCaptureChange?.(true);
    }
  }

  private resetInput(): void {
    this.openingInput = null;
    this.lastInputLevel = 0;
    this.sentLevel.clear();
    this.framer.clear();
    this.outgoingResampler.reset();
    this.options.onCaptureChange?.(false);
  }

  closeMicrophone(): void {
    if (this.closed || !this.microphoneWanted) return;
    this.microphoneWanted = false;
    this.resetInput();
    if (!this.isMoving()) this.reportFailure(this.io.closeInput());
  }

  /** A device step runs in the audio process; one that fails is told, never thrown. */
  private reportFailure(step: Promise<unknown>): void {
    step.catch((error: unknown) => {
      if (!this.closed) this.options.onError(errorMessage(error));
    });
  }

  switchDevices(devices: ConversationDevices): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.wantedDevices = { ...devices };
    if (this.switching === null && !sameDevices(this.devices, this.wantedDevices)) {
      this.switching = this.followWantedDevices();
    }
    return this.switching ?? Promise.resolve();
  }

  /** One move at a time; a change asked for during a move is made once it is done. */
  private async followWantedDevices(): Promise<void> {
    try {
      while (!this.closed && !sameDevices(this.devices, this.wantedDevices)) {
        await this.moveDevices(this.wantedDevices);
      }
    } catch (error) {
      this.inTransit = null;
      this.wantedDevices = this.devices;
      this.options.onError(errorMessage(error));
    } finally {
      this.switching = null;
    }
  }

  /**
   * Both devices are released and opened again together: the audio process holds one microphone
   * and speaker pair, and a canceller needs both. The old speaker ramps its cleared queue to
   * silence before it stops; what it had not played starts on the new one rising from silence.
   */
  private async moveDevices(target: ConversationDevices): Promise<void> {
    const previous = this.devices;
    const playing = await this.releaseDevices();
    await delay(playing ? SPEAKER_RELEASE_MILLISECONDS : 0);
    if (this.closed) return;
    await this.io.stop();
    if (this.closed) return;
    const opened = await this.openEither(target, previous);
    if (this.closed) {
      await opened?.io.stop();
      return;
    }
    if (opened === null) return;
    if (opened.devices === previous && sameDevices(this.wantedDevices, target)) {
      this.wantedDevices = previous;
    }
    await this.adoptDevices(opened.io, opened.devices);
  }

  /**
   * Clears the speaker and keeps what it had not played, as many samples as it reports it dropped;
   * returns whether anything was playing.
   */
  private async releaseDevices(): Promise<boolean> {
    this.ioGeneration += 1;
    this.inTransit = [];
    if (this.microphoneWanted) this.resetInput();
    const dropped = await this.io.clear().catch(() => this.io.queuedSamples());
    const unplayed = this.unplayed.take(dropped);
    this.tap?.cleared(this.callClock.elapsed());
    this.inTransit = this.inTransit === null ? null : [unplayed, ...this.inTransit];
    return unplayed.length > 0;
  }

  /**
   * `target`, or `previous` again when `target` will not open; null when neither does, and then
   * the call has no devices left and is told it lost them.
   */
  private async openEither(
    target: ConversationDevices,
    previous: ConversationDevices,
  ): Promise<{ io: VoiceIo; devices: ConversationDevices } | null> {
    try {
      return { io: await this.openIo(target), devices: target };
    } catch {
      try {
        const io = await this.openIo(previous);
        await this.tellRefused(target, previous);
        return { io, devices: previous };
      } catch (error) {
        this.inTransit = null;
        this.wantedDevices = this.devices;
        this.deviceLost(errorMessage(error));
        return null;
      }
    }
  }

  private async tellRefused(
    target: ConversationDevices,
    previous: ConversationDevices,
  ): Promise<void> {
    for (const direction of AUDIO_DIRECTIONS) {
      if (target[direction] === previous[direction]) continue;
      const stayedOn = (await namedDevice(this.component, direction, previous[direction])) ?? {
        id: previous[direction] ?? "",
        name: previous[direction] ?? "the system default",
        isDefault: previous[direction] === undefined,
      };
      this.options.onDeviceFallback(direction, stayedOn, "refused");
    }
  }

  private async adoptDevices(io: VoiceIo, devices: ConversationDevices): Promise<void> {
    const rates = { from: this.io.outputRate, to: io.outputRate };
    const carried = joinedSamples(this.inTransit ?? []);
    this.inTransit = null;
    this.io = io;
    this.devices = devices;
    this.duplexState = resolveDuplex(this.mode, this.cancelsEcho(io));
    this.outgoingResampler = new Resampler(io.inputRate, this.outgoingRate);
    this.tapConverter =
      io.outputRate === this.tapRate ? null : new Resampler(io.outputRate, this.tapRate);
    if (this.microphoneWanted) void this.startInput();
    this.quietTail = 0;
    const moved = this.chain.carryOver(carried, rates);
    this.rebuildChainBetweenReplies();
    if (moved.length > 0 || this.reply !== null) {
      this.fadeIn = new FadeIn(Math.round((io.outputRate * MOVED_FADE_IN_MILLISECONDS) / 1000));
    }
    this.play(moved);
    if (this.options.reportCall && !this.callReported) {
      this.outputDevice = await namedOutputDevice(this.component, devices.output);
    }
  }

  private isMoving(): boolean {
    return this.inTransit !== null;
  }

  setPlaybackSpeed(speed: number | undefined): void {
    if (this.closed) return;
    this.playbackSpeed = speed;
    this.rebuildChainBetweenReplies();
  }

  /**
   * Between replies, and only then, the chain is rebuilt for the speaker's rate and the speed
   * asked for: no reply's audio meets a new resampler or time-scaler halfway through.
   */
  private rebuildChainBetweenReplies(): void {
    if (this.reply !== null || this.drainTimer !== null || this.isMoving()) return;
    if (this.chain.rate === this.io.outputRate && this.chain.speed === this.playbackSpeed) return;
    this.chain = new PlaybackChain(this.io.outputRate, this.playbackSpeed);
  }

  receiveOpus(packet: AudioPacket): void {
    if (this.closed || this.discarding) return;
    const reply = this.reply ?? this.beginReply("opus");
    this.reportCall("opus", OPUS_SAMPLE_RATE);
    reply.trace?.packet(packet.sequence, packet.timestamp, packet.payload.length);
    reply.packets += 1;
    // The speaker ran dry and the reply went on: that gap was heard.
    if (reply.dry) reply.underruns += 1;
    reply.dry = false;
    const position = packet.sequence & 0xffff;
    const distance =
      reply.newestSequence === null ? null : sequenceDistance(reply.newestSequence, position);
    const duplicatesBefore = this.jitter.counts().duplicate;
    this.jitter.push(packet.sequence, packet.payload);
    const duplicateAdded = this.jitter.counts().duplicate > duplicatesBefore;
    if (distance === null || distance > 0) reply.newestSequence = position;
    else if (distance < 0 && !duplicateAdded) reply.sawReorder = true;
    this.playDue();
    if (reply.startedAt === null && this.jitter.isStarted()) reply.startedAt = this.clock();
    this.armDrain(JITTER_DRAIN_MILLISECONDS);
  }

  private playDue(): void {
    for (let due = this.jitter.pop(); due !== undefined; due = this.jitter.pop()) {
      this.missingHeldSince = null;
      this.decodeAndPlay(due, due === null ? this.jitter.peekDue() : undefined);
    }
  }

  private clock(): number {
    return (this.options.now ?? (() => performance.now()))();
  }

  private beginReply(mode: ReplyPlayout["mode"]): ReplyPlayout {
    const timer = this.options.playoutTimer ?? intervalTimer;
    const firstPacketAt = this.clock();
    const reply: ReplyPlayout = {
      mode,
      trace: this.options.reportPlayback
        ? new ReplyTrace(this.callClock, this.packetOrder, firstPacketAt, MIN_OPUS_PAYLOAD_BYTES)
        : null,
      firstPacketAt,
      startedAt: null,
      packets: 0,
      underruns: 0,
      dry: false,
      concealedUnderrun: 0,
      minQueued: null,
      maxQueued: null,
      countsAtStart: this.jitter.counts(),
      nativeUnderrunsAtStart: this.io.telemetry?.().underruns ?? null,
      newestSequence: null,
      sawReorder: false,
      stopTimer: () => {},
    };
    this.reply = reply;
    reply.stopTimer = timer(() => this.checkPlayout(), PLAYOUT_CHECK_MILLISECONDS);
    return reply;
  }

  /**
   * While a reply plays, a speaker about to run dry does not wait for a missing packet that
   * holds back packets already here: the missing one is concealed and the rest play. While
   * native playout is re-buffering, wait briefly so late out-of-order packets arrive losslessly.
   */
  private checkPlayout(): void {
    const reply = this.reply;
    if (reply === null || this.closed || this.discarding || this.isMoving()) return;
    reply.trace?.tick();
    if (reply.startedAt === null) return;
    const queued = this.io.queuedSamples();
    reply.trace?.queued(this.samplesToMilliseconds(queued));
    reply.minQueued = Math.min(reply.minQueued ?? queued, queued);
    reply.maxQueued = Math.max(reply.maxQueued ?? queued, queued);
    if (queued === 0) reply.dry = true;
    if (reply.mode === "pcm16") return;
    const reportedPeriodMs = this.samplesToMilliseconds(this.io.telemetry?.().periodSamples ?? 0);
    const lowWaterMs = Math.max(
      FRAME_MILLISECONDS * PLAYOUT_LOW_WATER_FRAMES,
      2 * reportedPeriodMs,
    );
    const lowWater = (this.io.outputRate * lowWaterMs) / 1000;
    const rebuffering = this.io.isRebuffering?.() === true;
    if (
      (!rebuffering && queued >= lowWater) ||
      !this.jitter.isStarted() ||
      this.jitter.held() === 0 ||
      this.jitter.peekDue() !== undefined
    ) {
      this.missingHeldSince = null;
      return;
    }
    if (rebuffering) {
      const now = this.clock();
      this.missingHeldSince ??= now;
      if (now - this.missingHeldSince < 2 * FRAME_MILLISECONDS) return;
    }
    if (this.jitter.giveUpMissing() !== null) return;
    this.missingHeldSince = null;
    reply.concealedUnderrun += 1;
    reply.dry = false;
    this.decodeAndPlay(null, this.jitter.peekDue());
    this.playDue();
  }

  private endReply(ended: ReplyPlaybackStats["ended"]): void {
    this.missingHeldSince = null;
    const reply = this.reply;
    if (reply === null) return;
    this.reply = null;
    reply.stopTimer();
    const counts = this.jitter.counts();
    const before = reply.countsAtStart;
    const lateDelta = counts.late - before.late;
    if (reply.mode === "opus") {
      if (reply.sawReorder || lateDelta > 0) {
        const step = lateDelta > 0 ? 2 : 1;
        this.jitter.setDepth(Math.min(JITTER_MAX_DEPTH_PACKETS, this.jitter.depth + step));
      } else if (ended === "drained" && this.jitter.depth > JITTER_DEPTH_PACKETS) {
        this.jitter.setDepth(this.jitter.depth - 1);
      }
    }
    const telemetry = this.io.telemetry?.();
    const nativeUnderruns =
      telemetry !== undefined && reply.nativeUnderrunsAtStart !== null
        ? Math.max(0, telemetry.underruns - reply.nativeUnderrunsAtStart)
        : undefined;
    const millis = (samples: number | null): number | null =>
      samples === null ? null : Math.round(this.samplesToMilliseconds(samples));
    const stats: ReplyPlaybackStats = {
      ended,
      packets: reply.packets,
      startLatencyMs:
        reply.startedAt === null ? null : Math.round(reply.startedAt - reply.firstPacketAt),
      underruns: reply.underruns,
      concealedUnderrun: reply.concealedUnderrun,
      concealedLost: counts.lost - before.lost,
      skippedGaps: counts.skipped - before.skipped,
      late: lateDelta,
      duplicate: counts.duplicate - before.duplicate,
      minQueuedMs: millis(reply.minQueued),
      maxQueuedMs: millis(reply.maxQueued),
      ...(nativeUnderruns !== undefined ? { nativeUnderruns } : {}),
      ...(telemetry !== undefined
        ? { targetMs: telemetry.targetMs, periodSamples: telemetry.periodSamples }
        : {}),
    };
    if (reply.trace) this.options.reportPlayback?.(stats, reply.trace.finish());
  }

  private samplesToMilliseconds(samples: number): number {
    return (samples * 1000) / this.io.outputRate;
  }

  /** `null` is a lost packet: recovered via in-band FEC when `fecNext` follows, else concealed. */
  private decodeAndPlay(payload: Uint8Array | null, fecNext?: Uint8Array): void {
    const trace = this.reply?.trace;
    if (payload !== null && payload.length < MIN_OPUS_PAYLOAD_BYTES) {
      trace?.decoded("short");
      return;
    }
    trace?.decoded(payload === null ? "concealed" : "audio");
    const decoded =
      payload === null &&
      fecNext !== undefined &&
      fecNext.length >= MIN_OPUS_PAYLOAD_BYTES &&
      this.decoder.decodeFec
        ? this.decoder.decodeFec(fecNext)
        : this.decoder.decode(payload);
    this.play(this.chain.fromOpus(decoded));
  }

  /** A reply ends once its audio stops arriving for a while: held audio plays, the chain may change. */
  private armDrain(delayMs: number): void {
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = setTimeout(() => {
      // An event loop that was busy runs a due timer before packets already waiting on the
      // socket. One more turn lets them in first, and any of them arms the drain again.
      this.drainTimer = setTimeout(() => this.drainReply(), 0);
    }, delayMs);
  }

  private drainReply(): void {
    this.drainTimer = null;
    if (this.closed || this.discarding) return;
    const drained = this.jitter.drain();
    for (let index = 0; index < drained.length; index += 1) {
      const payload = drained[index] ?? null;
      const fecNext = payload === null ? (drained[index + 1] ?? undefined) : undefined;
      this.decodeAndPlay(payload, fecNext);
    }
    this.play(this.chain.flush());
    this.io.flush?.();
    this.endReply("drained");
    this.rebuildChainBetweenReplies();
    if (this.drainWaiters.length > 0) this.checkPlaybackDrained();
  }

  private cancelDrain(): void {
    if (this.drainTimer !== null) clearTimeout(this.drainTimer);
    this.drainTimer = null;
  }

  receivePcm16(pcm: Uint8Array, sampleRate: number): void {
    if (this.closed || this.discarding) return;
    const reply = this.reply ?? this.beginReply("pcm16");
    this.reportCall("pcm16", sampleRate);
    reply.trace?.pcmChunk(pcm.byteLength);
    reply.packets += 1;
    const samples = this.chain.fromPcm(decodePcm16(pcm), sampleRate);
    if (reply.dry && samples.length > 0) {
      reply.underruns += 1;
      reply.dry = false;
    }
    this.play(samples);
    if (reply.startedAt === null && samples.length > 0) reply.startedAt = this.clock();
    this.armDrain(PCM_DRAIN_MILLISECONDS);
  }

  dropPlayback(): void {
    if (this.closed) return;
    this.discarding = true;
    this.cancelDrain();
    this.endReply("dropped");
    if (!this.isMoving()) this.reportFailure(this.io.clear());
    this.unplayed.clear();
    this.quietTail = 0;
    if (this.isMoving()) this.inTransit = [];
    this.fadeIn = null;
    this.tap?.cleared(this.callClock.elapsed());
    this.jitter.clear();
    this.chain.reset();
    this.rebuildChainBetweenReplies();
    this.gate.release();
    this.resolveDrainWaiters();
  }

  acceptPlayback(): void {
    this.discarding = false;
  }

  whenPlaybackDrained(): Promise<void> {
    if (this.closed || this.discarding || this.isPlaybackDrained()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
      this.schedulePlaybackPoll();
    });
  }

  isPlaying(): boolean {
    return !this.closed && this.io.queuedSamples() > 0;
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  private setSpeaking(speaking: boolean): void {
    if (this.speaking === speaking) return;
    this.speaking = speaking;
    if (speaking && this.options.onSpeechChange) this.schedulePlaybackPoll();
    this.options.onSpeechChange?.();
  }

  private playedPause(waiting: number): boolean {
    // Silent packets can continue indefinitely. Count only silence already played.
    return this.samplesToMilliseconds(this.quietTail - waiting) >= SPEECH_PAUSE_MILLISECONDS;
  }

  playbackLevel(): number {
    return this.closed ? 0 : this.io.level();
  }

  inputLevel(): number {
    return this.closed || !this.microphoneWanted ? 0 : this.lastInputLevel;
  }

  levels(): ConversationLevels {
    if (this.closed) return { microphone: 0, output: 0 };
    return {
      microphone: this.microphoneWanted ? louder(this.sentLevel.rms()) : 0,
      output: louder(this.io.level()),
    };
  }

  counts(): ConversationAudioCounts {
    return { ...this.jitter.counts(), overflowed: this.overflowed };
  }

  close(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.closed = true;
    this.ioGeneration += 1;
    this.microphoneWanted = false;
    this.openingInput = null;
    this.cancelDrain();
    this.endReply("closed");
    this.jitter.clear();
    this.chain.reset();
    this.unplayed.clear();
    this.inTransit = null;
    void this.tap?.close();
    this.resolveDrainWaiters();
    return this.io.stop();
  }

  /** Audio carried across a device move still waits to be played. */
  private isPlaybackDrained(): boolean {
    return (
      !this.isMoving() &&
      this.jitter.held() === 0 &&
      this.chain.bufferedSamples() === 0 &&
      this.io.queuedSamples() === 0
    );
  }

  private schedulePlaybackPoll(): void {
    if (this.playbackPollTimer !== null) return;
    this.playbackPollTimer = setTimeout(() => {
      this.playbackPollTimer = null;
      this.checkPlaybackDrained();
    }, this.playbackDrainPollMs);
  }

  private checkPlaybackDrained(): void {
    if (this.closed || this.discarding || this.isPlaybackDrained()) {
      this.setSpeaking(false);
      this.resolveDrainWaiters();
      return;
    }
    if (!this.isMoving() && this.playedPause(this.io.queuedSamples())) this.setSpeaking(false);
    if (this.speaking || this.drainWaiters.length > 0) this.schedulePlaybackPoll();
  }

  private resolveDrainWaiters(): void {
    this.speaking = false;
    if (this.playbackPollTimer !== null) {
      clearTimeout(this.playbackPollTimer);
      this.playbackPollTimer = null;
    }
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }

  /** While the devices move, samples wait for the new speaker instead. */
  private play(samples: Float32Array): void {
    if (samples.length === 0) return;
    if (this.inTransit !== null) {
      this.inTransit.push(samples);
      return;
    }
    const shaped = this.fadeIn?.apply(samples) ?? samples;
    if (this.fadeIn?.isDone()) this.fadeIn = null;
    const audible = shaped.some(isAudible);
    const waiting = this.io.queuedSamples();
    // A continuous Opus stream cannot catch up after a device stall unless idle silence yields.
    const silenceLimitMs = Math.max(
      PLAYOUT_START_MILLISECONDS,
      (this.io.targetMilliseconds?.() ?? 0) + 40,
    );
    if (!audible && this.playedPause(waiting)) {
      this.setSpeaking(false);
      if (this.reply && this.samplesToMilliseconds(waiting) > silenceLimitMs) return;
    }
    const afterSilence = this.tap !== null && waiting === 0;
    // Past a reply's first burst its audio continues it.
    const continuesReply = this.reply !== null && this.reply.startedAt !== null;
    const accepted = this.io.write(shaped, {
      continuesReply,
      localTimeScaled: this.chain.scalesTime(),
    });
    const queued = shaped.subarray(0, accepted);
    if (accepted === shaped.length ? audible : queued.some(isAudible)) {
      this.quietTail = 0;
      this.setSpeaking(true);
    } else {
      this.quietTail += accepted;
    }
    this.unplayed.add(queued);
    this.unplayed.keepLast(this.io.queuedSamples());
    this.overflowed += shaped.length - accepted;
    if (accepted > 0) this.reply?.trace?.written(this.samplesToMilliseconds(accepted));
    this.tap?.pushed(this.tapConverter?.push(queued) ?? queued, {
      atMs: this.callClock.elapsed(),
      afterSilence,
      refused: shaped.length - accepted,
    });
  }

  private reportCall(
    encoding: CallPlaybackSetup["incoming"]["encoding"],
    sampleRate: number,
  ): void {
    const report = this.options.reportCall;
    if (!report || this.callReported) return;
    this.callReported = true;
    report({
      startedAt: this.callClock.startedAt,
      incoming: { encoding, sampleRate },
      output: {
        requestedId: this.devices.output ?? null,
        device: this.outputDevice,
        sampleRate: this.io.outputRate,
      },
      input: { sampleRate: this.io.inputRate },
      duplex: this.duplexState,
      resampler: {
        sourceRate: sampleRate,
        targetRate: this.io.outputRate,
        passthrough: sampleRate === this.io.outputRate,
      },
    });
  }

  handleInput(samples: Float32Array): void {
    if (this.closed || !this.microphoneWanted) return;
    this.lastInputLevel = rootMeanSquare(samples);
    try {
      for (const frame of this.framer.push(this.outgoingResampler.push(samples))) {
        const heard = this.isHeard();
        this.sentLevel.push(heard ? frame : null, frame.length);
        if (heard) this.options.send(this.encode(frame));
      }
    } catch (error) {
      this.options.onError(errorMessage(error));
    }
  }

  private isHeard(): boolean {
    return (
      this.duplexState.microphoneDuringPlayback ||
      this.gate.isOpen(this.io.queuedSamples() > this.quietTail)
    );
  }

  private encode(frame: Float32Array): Uint8Array {
    return this.encoder ? this.encoder.encode(frame) : encodePcm16(frame);
  }
}

function sameDevices(left: ConversationDevices, right: ConversationDevices): boolean {
  return left.input === right.input && left.output === right.output;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The device `requestedId` names, or the system default when it names none; null when unknown. */
async function namedDevice(
  component: AudioComponent,
  direction: AudioDirection,
  requestedId: string | undefined,
): Promise<AudioDevice | null> {
  try {
    const listed = await component.listDevices();
    const devices = direction === "input" ? listed.inputs : listed.outputs;
    const device =
      requestedId === undefined
        ? devices.find((candidate) => candidate.isDefault)
        : devices.find((candidate) => candidate.id === requestedId);
    return device ?? null;
  } catch {
    return null;
  }
}

async function namedOutputDevice(
  component: AudioComponent,
  requestedId: string | undefined,
): Promise<CallPlaybackSetup["output"]["device"]> {
  const device = await namedDevice(component, "output", requestedId);
  return device ? { id: device.id, name: device.name } : null;
}

function isAudible(sample: number): boolean {
  return Math.abs(sample) > QUIET_PEAK;
}

function louder(rms: number): number {
  return Math.min(1, LEVEL_GAIN * rms);
}

/**
 * The RMS of the frames last sent, over a window of samples; a frame the echo gate held back
 * counts as silence, since the provider heard nothing of it. Frames are kept whole, so the
 * window is as long as the fewest recent frames that cover it. Nothing is computed until the
 * level is read: a conversation nobody meters pays only for keeping two frame references.
 */
class SentLevel {
  private frames: Array<{ samples: Float32Array | null; length: number; energy: number | null }> =
    [];

  constructor(private readonly window: number) {}

  push(frame: Float32Array | null, length: number): void {
    this.frames.push({ samples: frame, length, energy: frame ? null : 0 });
    let covered = 0;
    for (const kept of this.frames) covered += kept.length;
    while (this.frames.length > 1 && covered - (this.frames[0]?.length ?? 0) >= this.window) {
      covered -= this.frames.shift()?.length ?? 0;
    }
  }

  rms(): number {
    let energy = 0;
    let length = 0;
    for (const frame of this.frames) {
      frame.energy ??= sumOfSquares(frame.samples);
      energy += frame.energy;
      length += frame.length;
    }
    return length === 0 ? 0 : Math.sqrt(energy / length);
  }

  clear(): void {
    this.frames = [];
  }
}

function sumOfSquares(samples: Float32Array | null): number {
  if (!samples) return 0;
  let energy = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index] ?? 0;
    energy += sample * sample;
  }
  return energy;
}

function rootMeanSquare(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  return Math.min(1, Math.sqrt(sum / samples.length));
}

/** What a voice I/O's callbacks reach: the pipeline, once it exists. */
interface DeviceListener {
  generation(): number;
  handleInput(samples: Float32Array): void;
  deviceLost(message: string): void;
}

/**
 * Opens one pair of devices whose callbacks count only while the pipeline is still on
 * `generation`, the first pair (generation 0) also before the pipeline exists.
 */
function openDevices(
  component: AudioComponent,
  opening: {
    devices: ConversationDevices;
    mode: DuplexMode;
    generation: number;
    listener: () => DeviceListener | null;
    options: Pick<ConversationAudioOptions, "onDeviceFallback" | "onError">;
  },
): Promise<VoiceIo> {
  const { listener, generation } = opening;
  const isCurrent = (): boolean => (listener()?.generation() ?? 0) === generation;
  return component.openVoiceIo(
    {
      ...opening.devices,
      echoCancellation: opening.mode === "full",
      queueLimitMilliseconds: PLAYBACK_QUEUE_LIMIT_MILLISECONDS,
    },
    {
      onInput: (samples) => {
        if (isCurrent()) listener()?.handleInput(samples);
      },
      onDeviceFallback: (direction, device) => {
        if (isCurrent()) opening.options.onDeviceFallback(direction, device, "lost");
      },
      onError: (message) => {
        if (isCurrent()) opening.options.onError(message);
      },
      onLost: (message) => {
        if (isCurrent()) listener()?.deviceLost(message);
      },
    },
  );
}

/** The devices a pipeline starts on, opened before it is built. */
interface DeviceOpening {
  io: VoiceIo;
  mode: DuplexMode;
  outputDevice: CallPlaybackSetup["output"]["device"];
  /** Hands the opened devices' callbacks to the pipeline. */
  adopt(pipeline: DeviceListener): void;
}

/**
 * Opens the speaker (and, closed, the microphone) for one conversation in the audio process, and
 * resolves once they run; rejects when they will not open. Microphone audio is resampled, framed
 * and encoded into `send`; incoming Opus goes through a jitter buffer and the decoder, incoming
 * PCM16 through a resampler, to the speaker.
 */
export async function startConversationAudio(
  component: AudioComponent,
  options: ConversationAudioOptions,
): Promise<ConversationAudio> {
  const mode = options.duplex ?? DEFAULT_DUPLEX_MODE;
  let pipeline: DeviceListener | null = null;
  // Audio that arrives before the pipeline exists has nowhere to go, and is dropped.
  const io = await openDevices(component, {
    devices: { ...options.devices },
    mode,
    generation: 0,
    listener: () => pipeline,
    options,
  });
  try {
    const outputDevice = options.reportCall
      ? await namedOutputDevice(component, options.devices?.output)
      : null;
    return new ConversationAudioPipeline(component, options, {
      io,
      mode,
      outputDevice,
      adopt: (built) => {
        pipeline = built;
      },
    });
  } catch (error) {
    await io.stop();
    throw error;
  }
}
