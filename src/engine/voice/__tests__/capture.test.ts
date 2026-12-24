import { afterEach, describe, expect, it } from "bun:test";
import type { AudioMethod } from "@/engine/voice/audio-process/protocol.ts";
import type { AudioProcess, SessionListener } from "@/engine/voice/audio-process/supervisor.ts";
import { type CaptureSource, startAudioCapture } from "@/engine/voice/capture.ts";

interface Requested {
  method: AudioMethod;
  params: Record<string, unknown>;
}

/** An audio process that records what it is asked and answers as `answer` says. */
function fakeProcess(answer: (request: Requested) => Promise<unknown>) {
  const requests: Requested[] = [];
  const listeners = new Map<number, SessionListener>();
  let next = 1;
  const audio = {
    open(listener: SessionListener) {
      const id = next;
      next += 1;
      listeners.set(id, listener);
      return { id, release: () => listeners.delete(id) };
    },
    request(method: AudioMethod, params: Record<string, unknown>) {
      const request = { method, params };
      requests.push(request);
      return answer(request);
    },
  };
  const source: CaptureSource = {
    // The fake carries the two members capture uses; the rest of the supervisor is not reached.
    audioProcess: async () => audio as unknown as AudioProcess,
  };
  return { source, requests, listeners };
}

const opened = async (request: Requested): Promise<unknown> =>
  request.method === "startCapture" ? { sampleRate: 16_000 } : null;

const quiet = { onData: () => {}, onLevel: () => {}, onError: () => {} };

function start(
  source: CaptureSource,
  deviceId?: string,
  onError: (message: string) => void = quiet.onError,
) {
  return startAudioCapture(
    16_000,
    quiet.onData,
    quiet.onLevel,
    onError,
    deviceId ? { deviceId } : undefined,
    source,
  );
}

const pending: Array<() => void> = [];
afterEach(() => {
  for (const release of pending.splice(0)) release();
});

describe("dictation capture in the audio process", () => {
  it("opens the saved microphone and stops it there", async () => {
    const { source, requests, listeners } = fakeProcess(opened);
    const capture = await start(source, "coreaudio:fixture-mic");
    capture.stop();
    expect(requests.map(({ method, params }) => [method, params.device])).toEqual([
      ["startCapture", "coreaudio:fixture-mic"],
      ["stopCapture", undefined],
    ]);
    expect(listeners.size).toBe(0);
  });

  it("names no device when none is saved", async () => {
    const { source, requests } = fakeProcess(opened);
    (await start(source)).stop();
    expect(requests[0]?.params).not.toHaveProperty("device");
  });

  it("resamples what the microphone records to PCM16 at the provider's rate", async () => {
    const { source, listeners } = fakeProcess(opened);
    const chunks: Buffer[] = [];
    const capture = await startAudioCapture(
      16_000,
      (chunk) => chunks.push(chunk),
      () => {},
      () => {},
      undefined,
      source,
    );
    for (const listener of listeners.values())
      listener.capture?.(new Float32Array(1_600).fill(0.5));
    const bytes = chunks.reduce((total, chunk) => total + chunk.length, 0);
    // The resampler keeps its last sample to interpolate against the next chunk.
    expect(bytes).toBeGreaterThanOrEqual(3_196);
    expect(bytes).toBeLessThanOrEqual(3_200);
    expect(chunks[0]?.readInt16LE(0)).toBeGreaterThan(16_000);
    capture.stop();
  });

  it("names the Microphone setting when the saved device fails to open", async () => {
    const { source } = fakeProcess(async () => {
      throw new Error("device is busy");
    });
    await expect(start(source, "coreaudio:fixture-busy")).rejects.toThrow(
      "The Microphone chosen in /config could not be opened: device is busy.",
    );
  });

  it("tells the dictation its microphone stopped when the audio process is lost", async () => {
    const { source, listeners } = fakeProcess(opened);
    const errors: string[] = [];
    await start(source, undefined, (message) => errors.push(message));
    for (const listener of listeners.values()) {
      listener.lost("the audio process did not answer startCapture within 8 s");
    }
    expect(errors).toEqual([
      "The microphone stopped: the audio process did not answer startCapture within 8 s.",
    ]);
  });

  it("fails a start the audio process never answers instead of waiting on it", async () => {
    const { source } = fakeProcess(
      () =>
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("the audio process did not answer")), 20);
          pending.push(() => clearTimeout(timer));
        }),
    );
    await expect(start(source)).rejects.toThrow("the audio process did not answer");
  });

  it("refuses a saved device when this build has no audio process, instead of the default", async () => {
    const source: CaptureSource = { audioProcess: async () => null };
    await expect(start(source, "coreaudio:fixture-mic")).rejects.toThrow(
      "Microphone chosen in /config",
    );
  });
});
