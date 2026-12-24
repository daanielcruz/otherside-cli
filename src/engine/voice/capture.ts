import { spawnSync } from "node:child_process";
import { sharedAudioProcess } from "@/engine/voice/audio-process/index.ts";
import { embeddedAudioProcess } from "@/engine/voice/audio-process/launch.ts";
import type { AudioProcess } from "@/engine/voice/audio-process/supervisor.ts";
import { stopProcessGroup } from "@/kernel/std/proc/process-groups/index.ts";
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import { Pcm16Resampler } from "./pcm.ts";

export interface AudioCaptureOptions {
  /** Device id from `listConversationDevices`; omitted means the system default. */
  deviceId?: string;
}

export interface AudioCapture {
  stop(): void;
}

/** Where dictation's microphone is opened: the audio process, or null in a build without it. */
export interface CaptureSource {
  audioProcess(): Promise<AudioProcess | null>;
}

const BUILT_CAPTURE_SOURCE: CaptureSource = {
  audioProcess: async () => ((await embeddedAudioProcess()) === null ? null : sharedAudioProcess()),
};

function hasCommand(command: string): boolean {
  return spawnSync(command, ["--version"], { stdio: "ignore", timeout: 2_000 }).error === undefined;
}

function levelOfPcm16(chunk: Buffer): number {
  if (chunk.length < 2) return 0;
  let energy = 0;
  const samples = Math.floor(chunk.length / 2);
  for (let offset = 0; offset + 1 < chunk.length; offset += 2) {
    const sample = chunk.readInt16LE(offset);
    energy += sample * sample;
  }
  // RMS in 16-bit sample units, normalized against 2000 with a sqrt curve
  // so quiet speech still spans the visualizer's full range.
  const rms = Math.sqrt(energy / samples);
  return Math.sqrt(Math.min(rms / 2000, 1));
}

function recorder(targetRate: number): { command: string; args: string[] } | null {
  if (process.platform === "linux") {
    if (hasCommand("pw-record")) {
      return {
        command: "pw-record",
        args: ["--rate", String(targetRate), "--channels", "1", "--format", "s16", "-"],
      };
    }
    if (hasCommand("parec")) {
      return {
        command: "parec",
        args: ["--raw", "--format=s16le", `--rate=${targetRate}`, "--channels=1"],
      };
    }
    if (hasCommand("arecord")) {
      return {
        command: "arecord",
        args: ["-q", "-t", "raw", "-f", "S16_LE", "-c", "1", "-r", String(targetRate), "-"],
      };
    }
  }
  if (process.platform !== "win32" && hasCommand("rec")) {
    return {
      command: "rec",
      args: [
        "-q",
        "--buffer",
        "1024",
        "-t",
        "raw",
        "-r",
        String(targetRate),
        "-e",
        "signed",
        "-b",
        "16",
        "-c",
        "1",
        "-",
      ],
    };
  }
  return null;
}

function savedMicrophoneError(error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  const trimmed = detail.replace(/\.$/, "");
  return new Error(`The Microphone chosen in /config could not be opened: ${trimmed}.`);
}

function startSubprocessCapture(
  targetRate: number,
  onData: (chunk: Buffer) => void,
  onLevel: (level: number) => void,
  onError: (message: string) => void,
  deviceId?: string,
): AudioCapture {
  if (deviceId) {
    throw new Error(
      "The Microphone chosen in /config needs the audio process; choose System default in /config to use the fallback recorder.",
    );
  }
  const selected = recorder(targetRate);
  if (!selected) {
    throw new Error(
      process.platform === "win32"
        ? "native microphone capture is unavailable"
        : "microphone capture requires the audio process or SoX/arecord/PipeWire",
    );
  }
  // An owned group: a crashed or killed CLI never leaves the microphone recording.
  const child = spawnOwnedProcess(
    [selected.command, ...selected.args],
    { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
    { kind: "service" },
  );
  let stopped = false;
  let stderr = "";
  void (async () => {
    for await (const value of child.stdout) {
      const chunk = Buffer.from(value);
      onLevel(levelOfPcm16(chunk));
      onData(chunk);
    }
  })().catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)));
  void (async () => {
    for await (const value of child.stderr) {
      if (stderr.length < 500) stderr += new TextDecoder().decode(value);
    }
  })().catch(() => {});
  void child.exited.then((code) => {
    if (!stopped && code !== 0) onError(stderr.trim() || `microphone recorder exited with ${code}`);
  });
  return {
    stop() {
      if (stopped) return;
      stopped = true;
      void stopProcessGroup(child.pid);
    },
  };
}

function sampleRateOf(value: unknown): number {
  if (typeof value === "object" && value !== null) {
    const rate = (value as Record<string, unknown>).sampleRate;
    if (typeof rate === "number" && rate > 0) return rate;
  }
  throw new Error("the audio process answered the capture with something unreadable");
}

/**
 * Dictation from the microphone in the audio process, resampled here to `targetRate` PCM16. The
 * process opening the device never holds up the cli: a hung one fails the start or, once
 * started, reports the capture lost through `onError`.
 */
async function startProcessCapture(
  audio: AudioProcess,
  targetRate: number,
  callbacks: {
    onData(chunk: Buffer): void;
    onLevel(level: number): void;
    onError(message: string): void;
  },
  deviceId: string | undefined,
): Promise<AudioCapture> {
  let resampler: Pcm16Resampler | null = null;
  let stopped = false;
  const session = audio.open({
    capture: (samples) => {
      const encoded = resampler?.push(samples);
      if (!encoded || stopped) return;
      callbacks.onLevel(encoded.level);
      if (encoded.pcm.length > 0) callbacks.onData(encoded.pcm);
    },
    event: (event) => {
      if (!stopped && event.event !== "fallback") callbacks.onError(event.message);
    },
    lost: (message) => {
      if (stopped) return;
      stopped = true;
      callbacks.onError(`The microphone stopped: ${message}.`);
    },
  });
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    session.release();
    // A stop the process cannot answer ends the process, which releases the microphone too.
    audio.request("stopCapture", { session: session.id }).catch(() => {});
  };
  try {
    const started = await audio.request("startCapture", {
      session: session.id,
      ...(deviceId ? { device: deviceId } : {}),
    });
    resampler = new Pcm16Resampler(sampleRateOf(started), targetRate);
  } catch (error) {
    stop();
    if (deviceId) throw savedMicrophoneError(error);
    throw error;
  }
  return { stop };
}

/**
 * Starts dictation capture at `targetRate` from the saved microphone, or the system default.
 * Resolves once the microphone records; rejects when it will not open.
 */
export async function startAudioCapture(
  targetRate: number,
  onData: (chunk: Buffer) => void,
  onLevel: (level: number) => void,
  onError: (message: string) => void,
  options?: AudioCaptureOptions,
  source: CaptureSource = BUILT_CAPTURE_SOURCE,
): Promise<AudioCapture> {
  const deviceId = options?.deviceId || undefined;
  const audio = await source.audioProcess();
  if (!audio) return startSubprocessCapture(targetRate, onData, onLevel, onError, deviceId);
  return startProcessCapture(audio, targetRate, { onData, onLevel, onError }, deviceId);
}
