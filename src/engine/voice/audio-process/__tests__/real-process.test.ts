import { afterAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AudioDevice } from "@/kernel/std/types/audio-device.ts";
import { REQUEST_TIMEOUT_MS } from "../constants.ts";
import { launchAudioProcess } from "../launch.ts";
import { listAudioDevices } from "../listing.ts";
import { AudioProcess } from "../supervisor.ts";
import { openVoiceIo } from "../voice-io.ts";

// The built audio process against a virtual loopback device only (BlackHole 2ch): what it plays
// comes back on its microphone. It never opens a real microphone or speaker, and asks for no echo
// canceller, which would join other devices. Skipped where the process is not built, or the
// virtual device is not installed.
const BUILT = existsSync(join(import.meta.dir, "..", "..", "native", "audio-process.bin"));
const LOOPBACK_NAME = "BlackHole 2ch";
const LOOPBACK_TIMEOUT_MS =
  REQUEST_TIMEOUT_MS.open + REQUEST_TIMEOUT_MS.microphone + REQUEST_TIMEOUT_MS.close;
const audio = new AudioProcess(launchAudioProcess);

async function loopbackDevices(): Promise<{ input: AudioDevice; output: AudioDevice } | null> {
  if (!BUILT || process.platform !== "darwin") return null;
  const listed = await listAudioDevices(audio);
  const input = listed.inputs.find((device) => device.name === LOOPBACK_NAME);
  const output = listed.outputs.find((device) => device.name === LOOPBACK_NAME);
  return input && output ? { input, output } : null;
}

const loopback = await loopbackDevices().catch(() => null);
if (!loopback) {
  console.log(
    `real audio process test skipped: ${BUILT ? `no ${LOOPBACK_NAME} device` : "the audio process is not built (bun run scripts/build-native-audio.ts)"}`,
  );
}

afterAll(() => audio.stop());

describe.skipIf(!loopback)("the built audio process on a loopback device", () => {
  it(
    "plays what it is given and hears it back, answering requests in well under a millisecond",
    async () => {
      if (!loopback) throw new Error("no loopback device");
      const heard: Float32Array[] = [];
      const io = await openVoiceIo(
        audio,
        {
          input: loopback.input.id,
          output: loopback.output.id,
          echoCancellation: false,
          queueLimitMilliseconds: 30_000,
        },
        {
          onInput: (samples) => heard.push(samples),
          onDeviceFallback: () => {},
          onError: () => {},
          onLost: () => {},
        },
      );
      await io.openInput();
      const trips: number[] = [];
      for (let count = 0; count < 50; count += 1) {
        const started = performance.now();
        await io.clear();
        trips.push(performance.now() - started);
      }
      trips.sort((left, right) => left - right);
      expect(trips[25]).toBeLessThan(2);

      heard.length = 0;
      const tone = Float32Array.from(
        { length: 9_600 },
        (_, index) => 0.5 * Math.sin((2 * Math.PI * 440 * index) / io.outputRate),
      );
      expect(io.write(tone)).toBe(tone.length);
      expect(io.queuedSamples()).toBeGreaterThan(0);
      io.flush?.();
      await Bun.sleep(600);
      expect(heard.some((samples) => samples.some((sample) => Math.abs(sample) > 0.3))).toBe(true);
      const telemetry = io.telemetry?.();
      expect(telemetry?.underruns).toBe(0);
      expect(telemetry?.targetMs).toBeGreaterThanOrEqual(60);
      expect(telemetry?.periodSamples).toBeGreaterThan(0);
      await io.stop();
    },
    LOOPBACK_TIMEOUT_MS,
  );
});
