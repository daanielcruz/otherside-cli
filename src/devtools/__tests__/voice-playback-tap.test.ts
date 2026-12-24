import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playbackTapOpener, TAP_BACKLOG_BYTES } from "@/devtools/voice-playback-tap.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const VARIABLES = ["OTHERSIDE_VOICE_PLAYBACK_TAP", "OTHERSIDE_VOICE_PLAYBACK_DIAG"] as const;
const saved = new Map(VARIABLES.map((name) => [name, process.env[name]]));
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "voice-tap-"));
  for (const name of VARIABLES) delete process.env[name];
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeScratch(directory);
});

const OUTPUT = { sampleRate: 48_000, startedAt: "2030-01-01T19:00:00.000Z" };
const push = (atMs: number, afterSilence = false) => ({ atMs, afterSilence, refused: 0 });

function ramp(length: number, from = 0): Float32Array {
  return Float32Array.from({ length }, (_, index) => (from + index) / 1_000_000 - 0.25);
}

describe("the playback tap", () => {
  it("is absent without its own variable, even with the diagnostic on", () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_DIAG = "1";
    expect(playbackTapOpener()).toBeNull();
    expect(readdirSync(directory)).toEqual([]);
  });

  it("is absent when its variable names a directory that does not exist", () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_TAP = join(directory, "missing");
    expect(playbackTapOpener()).toBeNull();
  });

  it("writes exactly the samples pushed, as float32 little-endian, beside a sidecar", async () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_TAP = directory;
    const tap = playbackTapOpener()?.(OUTPUT);
    const first = ramp(960);
    const second = ramp(480, 960);
    tap?.pushed(first, push(10, true));
    tap?.pushed(second, push(30));
    tap?.cleared(35);
    await tap?.close();
    const files = readdirSync(directory).sort();
    expect(files).toEqual([
      "voice-playback-2030-01-01T19-00-00.000Z.f32",
      "voice-playback-2030-01-01T19-00-00.000Z.json",
    ]);
    const audio = readFileSync(join(directory, files[0] ?? ""));
    expect(new Uint8Array(audio)).toEqual(
      new Uint8Array(Buffer.concat([Buffer.from(first.buffer), Buffer.from(second.buffer)])),
    );
    const sidecar = JSON.parse(readFileSync(join(directory, files[1] ?? ""), "utf8"));
    expect(sidecar).toMatchObject({
      format: "f32le",
      sampleRate: 48_000,
      channels: 1,
      startedAt: OUTPUT.startedAt,
      samples: 1_440,
      refusedSamples: 0,
      droppedSamples: 0,
      chunks: {
        count: 2,
        entries: [
          [960, 10, 1],
          [480, 30, 0],
        ],
        omitted: 0,
      },
      clears: { count: 1, entries: [{ sample: 1_440, atMs: 35 }] },
    });
  });

  it("drops what the disk is behind on and counts it, never waiting for it", async () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_TAP = directory;
    const tap = playbackTapOpener()?.(OUTPUT);
    const fits = ramp(TAP_BACKLOG_BYTES / 4 / 2 + 1);
    tap?.pushed(fits, push(0, true));
    tap?.pushed(fits, push(100));
    await tap?.close();
    const sidecar = JSON.parse(
      readFileSync(join(directory, "voice-playback-2030-01-01T19-00-00.000Z.json"), "utf8"),
    );
    expect(sidecar).toMatchObject({
      samples: fits.length,
      droppedSamples: fits.length,
      drops: { count: 1, entries: [{ sample: fits.length, atMs: 100, samples: fits.length }] },
    });
    expect(
      readFileSync(join(directory, "voice-playback-2030-01-01T19-00-00.000Z.f32")).length,
    ).toBe(fits.length * 4);
  });

  it("counts what the speaker's queue turned away", async () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_TAP = directory;
    const tap = playbackTapOpener()?.(OUTPUT);
    tap?.pushed(ramp(10), { atMs: 0, afterSilence: true, refused: 50 });
    await tap?.close();
    const sidecar = JSON.parse(
      readFileSync(join(directory, "voice-playback-2030-01-01T19-00-00.000Z.json"), "utf8"),
    );
    expect(sidecar).toMatchObject({ samples: 10, refusedSamples: 50 });
  });
});
