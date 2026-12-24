import { loadAudioAddon } from "@/engine/voice/addon.ts";
import {
  type AudioComponent,
  codecFrom,
  type OpusDecoder,
  type OpusEncoder,
  type VoiceIo,
  type VoiceIoListener,
  type VoiceIoRequest,
} from "@/engine/voice/conversation/component.ts";
import { OPUS_FRAME_SAMPLES } from "@/engine/voice/conversation/format.ts";
import type {
  AudioDevice,
  AudioDeviceList,
  AudioDirection,
} from "@/kernel/std/types/audio-device.ts";

export const PLACEHOLDER_DEVICES: AudioDeviceList = {
  inputs: [
    { id: "input-default", name: "Built-in Microphone", isDefault: true },
    { id: "input-headset", name: "Headset Microphone", isDefault: false },
  ],
  outputs: [
    { id: "output-default", name: "Built-in Speakers", isDefault: true },
    { id: "output-headset", name: "Headset", isDefault: false },
  ],
};

export class FakeVoiceIo implements VoiceIo {
  readonly inputRate: number;
  readonly outputRate: number;
  echoCancellation: boolean;
  onOpenInput?: () => void;
  inputOpen = false;
  stopped = false;
  clears = 0;
  flushes = 0;
  /** Whether each write said it continues a reply already playing. */
  readonly continuing: boolean[] = [];
  /** Whether each write said local time-scaling is active. */
  readonly localTimeScaled: boolean[] = [];
  targetMs = 0;
  rebuffering = false;
  nativeUnderruns = 0;
  periodSamples = 0;
  private queue: Float32Array[] = [];
  private played = new Float32Array(0);
  private readonly limit: number;

  constructor(
    readonly request: VoiceIoRequest,
    private readonly listener: VoiceIoListener,
    rates: { input: number; output: number },
    cancellerAvailable: boolean,
  ) {
    this.inputRate = rates.input;
    this.outputRate = rates.output;
    this.echoCancellation = request.echoCancellation && cancellerAvailable;
    this.limit = (request.queueLimitMilliseconds * rates.output) / 1000;
  }

  async openInput(): Promise<void> {
    this.onOpenInput?.();
    this.inputOpen = true;
  }

  async closeInput(): Promise<void> {
    this.inputOpen = false;
  }

  write(
    samples: Float32Array,
    placement?: { continuesReply: boolean; localTimeScaled?: boolean },
  ): number {
    this.continuing.push(placement?.continuesReply ?? false);
    this.localTimeScaled.push(placement?.localTimeScaled ?? false);
    const accepted = Math.max(0, Math.min(samples.length, this.limit - this.queuedSamples()));
    if (accepted > 0) this.queue.push(samples.slice(0, accepted));
    return accepted;
  }

  flush(): void {
    this.flushes += 1;
  }

  targetMilliseconds(): number {
    return this.targetMs;
  }

  isRebuffering(): boolean {
    return this.rebuffering;
  }

  telemetry(): { underruns: number; targetMs: number; periodSamples: number } {
    return {
      underruns: this.nativeUnderruns,
      targetMs: this.targetMs,
      periodSamples: this.periodSamples,
    };
  }

  async clear(): Promise<number> {
    const dropped = this.queuedSamples();
    this.clears += 1;
    this.queue = [];
    this.played = new Float32Array(0);
    return dropped;
  }

  queuedSamples(): number {
    return this.queue.reduce((total, chunk) => total + chunk.length, 0);
  }

  /** RMS of the last 5 ms the device played, as the native layer measures it. */
  level(): number {
    const window = Math.round(this.outputRate * 0.005);
    const recent = this.played.subarray(Math.max(0, this.played.length - window));
    if (recent.length === 0) return 0;
    let energy = 0;
    for (const sample of recent) energy += sample * sample;
    return Math.min(1, Math.sqrt(energy / window));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.inputOpen = false;
    this.queue = [];
    this.played = new Float32Array(0);
  }

  /** The device plays `count` samples from the queue, silence where it runs short. */
  play(count: number): Float32Array {
    const queued = this.drain();
    const played = new Float32Array(count);
    played.set(queued.subarray(0, count));
    if (queued.length > count) this.queue = [queued.slice(count)];
    this.played = played;
    return played;
  }

  /** Takes everything queued off the queue, as written; nothing is played. */
  drain(): Float32Array {
    const queued = new Float32Array(this.queuedSamples());
    let offset = 0;
    for (const chunk of this.queue) {
      queued.set(chunk, offset);
      offset += chunk.length;
    }
    this.queue = [];
    return queued;
  }

  /** The microphone delivers samples; a closed input delivers nothing, like the device. */
  speak(samples: Float32Array): void {
    if (this.inputOpen && !this.stopped) this.listener.onInput(samples);
  }

  /** The audio process that held this pair ended. */
  loseProcess(message: string): void {
    this.stopped = true;
    this.inputOpen = false;
    this.listener.onLost(message);
  }

  loseDevice(direction: AudioDirection): void {
    const list = direction === "input" ? PLACEHOLDER_DEVICES.inputs : PLACEHOLDER_DEVICES.outputs;
    const fallback = list.find((device) => device.isDefault) as AudioDevice;
    this.listener.onDeviceFallback(direction, fallback);
  }
}

type Codec = Pick<AudioComponent, "createOpusEncoder" | "createOpusDecoder">;

/** The built addon's Opus codec, or null when the addon is not built. No device is touched. */
export function builtOpusCodec(): Codec | null {
  return codecFrom(loadAudioAddon());
}

/** A lossless stand-in codec: a packet is the frame's float bytes. */
class FakeOpusEncoder implements OpusEncoder {
  constructor(private readonly frames: number[]) {}

  encode(frame: Float32Array): Uint8Array {
    this.frames.push(frame.length);
    return new Uint8Array(Float32Array.from(frame).buffer);
  }
}

class FakeOpusDecoder implements OpusDecoder {
  constructor(
    private readonly decoded: Array<Uint8Array | null>,
    private readonly fec: Uint8Array[],
  ) {}

  decode(packet: Uint8Array | null): Float32Array {
    this.decoded.push(packet);
    if (!packet) return new Float32Array(OPUS_FRAME_SAMPLES);
    return new Float32Array(Uint8Array.from(packet).buffer);
  }

  decodeFec(nextPacket: Uint8Array): Float32Array {
    this.decoded.push(null);
    this.fec.push(nextPacket);
    return new Float32Array(OPUS_FRAME_SAMPLES);
  }
}

export class FakeAudioComponent implements AudioComponent {
  readonly opened: FakeVoiceIo[] = [];
  readonly encodedFrameSizes: number[] = [];
  readonly decodedPackets: Array<Uint8Array | null> = [];
  readonly fecPackets: Uint8Array[] = [];

  constructor(
    private readonly settings: {
      cancellerAvailable?: boolean;
      inputRate?: number;
      outputRate?: number;
      /** A real codec instead of the stand-in; fake devices either way. */
      codec?: Codec;
      /** The rate a named device runs at, in place of `inputRate` or `outputRate`. */
      deviceRates?: Readonly<Record<string, number>>;
      /** Named devices that fail to open. */
      refusedDevices?: readonly string[];
    } = {},
  ) {}

  get io(): FakeVoiceIo {
    const current = this.opened.at(-1);
    if (!current) throw new Error("no voice I/O was opened");
    return current;
  }

  async listDevices(): Promise<AudioDeviceList> {
    return PLACEHOLDER_DEVICES;
  }

  async openVoiceIo(request: VoiceIoRequest, listener: VoiceIoListener): Promise<VoiceIo> {
    const refused = [request.input, request.output].find(
      (id) => id !== undefined && this.settings.refusedDevices?.includes(id),
    );
    if (refused !== undefined) throw new Error(`${refused} could not be opened`);
    const io = new FakeVoiceIo(
      request,
      listener,
      {
        input: this.rateOf(request.input) ?? this.settings.inputRate ?? 48_000,
        output: this.rateOf(request.output) ?? this.settings.outputRate ?? 48_000,
      },
      this.settings.cancellerAvailable ?? true,
    );
    this.opened.push(io);
    return io;
  }

  private rateOf(device: string | undefined): number | undefined {
    return device === undefined ? undefined : this.settings.deviceRates?.[device];
  }

  createOpusEncoder(): OpusEncoder {
    return this.settings.codec?.createOpusEncoder() ?? new FakeOpusEncoder(this.encodedFrameSizes);
  }

  createOpusDecoder(): OpusDecoder {
    return (
      this.settings.codec?.createOpusDecoder() ??
      new FakeOpusDecoder(this.decodedPackets, this.fecPackets)
    );
  }
}

export function tone(sampleRate: number, milliseconds: number, frequency = 440): Float32Array {
  const length = Math.round((sampleRate * milliseconds) / 1000);
  return Float32Array.from(
    { length },
    (_, index) => 0.5 * Math.sin((2 * Math.PI * frequency * index) / sampleRate),
  );
}
