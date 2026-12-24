import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnOwnedProcess } from "@/kernel/std/proc/process-groups/spawn.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { AUDIO_PROCESS_TIMING, type AudioProcessTiming } from "../constants.ts";
import { flushFrame, OutgoingKind, playFrame, speakerStatus } from "../protocol.ts";
import { SpeakerMirror } from "../speaker-mirror.ts";
import { type AudioChild, AudioProcess } from "../supervisor.ts";
import { openVoiceIo } from "../voice-io.ts";

const FAKE = join(import.meta.dir, "fake-audio-process.ts");
const FAST: AudioProcessTiming = {
  requestTimeoutMs: Object.fromEntries(
    Object.keys(AUDIO_PROCESS_TIMING.requestTimeoutMs).map((method) => [method, 1_500]),
  ) as AudioProcessTiming["requestTimeoutMs"],
  silenceLimitMs: 1_500,
  stallLimitMs: 200,
  watchIntervalMs: 50,
  idleExitMs: 60_000,
};
const REQUEST = { echoCancellation: true, queueLimitMilliseconds: 1_000 };

const started: AudioChild[] = [];
const processes: AudioProcess[] = [];

afterEach(() => {
  for (const audio of processes.splice(0)) audio.stop();
  for (const child of started.splice(0)) child.kill("SIGKILL");
});

/** A supervisor whose children are the fake, behaving as each launch in `behaviours` says. */
function supervised(behaviours: string[], timing = FAST) {
  const launched: AudioChild[] = [];
  const audio = new AudioProcess(async () => {
    const behaviour = behaviours[Math.min(launched.length, behaviours.length - 1)] ?? "answers";
    const child = spawnOwnedProcess(
      [process.execPath, FAKE, behaviour, "keeps-running"],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      { kind: "service" },
    );
    launched.push(child);
    started.push(child);
    return child;
  }, timing);
  processes.push(audio);
  return { audio, launched };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(done: () => boolean, what: string, limitMs = 5_000): Promise<void> {
  const deadline = performance.now() + limitMs;
  while (!done()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(10);
  }
}

/** Counts event-loop turns while `work` runs: a loop that was blocked counts none. */
async function loopTurnsDuring<T>(work: Promise<T>): Promise<{ result: T | Error; turns: number }> {
  let turns = 0;
  const ticker = setInterval(() => {
    turns += 1;
  }, 10);
  const result = await work.catch((error: unknown) =>
    error instanceof Error ? error : new Error(String(error)),
  );
  clearInterval(ticker);
  return { result, turns };
}

describe("audio process supervisor", () => {
  it("answers a request from a running process", async () => {
    const { audio } = supervised(["answers"]);
    const listed = await audio.request("list", {});
    expect(listed).toMatchObject({ inputs: [{ id: "fake:mic" }] });
  });

  it("fails a request the process never answers within its timeout, with the loop free meanwhile", async () => {
    const { audio, launched } = supervised(["hangs-open"]);
    const lost: string[] = [];
    const startedAt = performance.now();
    const { result, turns } = await loopTurnsDuring(
      openVoiceIo(audio, REQUEST, {
        onInput: () => {},
        onDeviceFallback: () => {},
        onError: () => {},
        onLost: (message) => lost.push(message),
      }),
    );
    const elapsed = performance.now() - startedAt;
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toBe(
      `the audio process did not answer open within ${FAST.requestTimeoutMs.open / 1000} s`,
    );
    expect(elapsed).toBeLessThan(4_000);
    expect(turns).toBeGreaterThan(10);
    const child = launched[0];
    if (!child) throw new Error("no child was started");
    await until(() => !isAlive(child.pid), "the hung child to be killed");
  });

  it("kills a process whose heartbeat stops and tells the open sessions", async () => {
    const { audio, launched } = supervised(["silent"]);
    const lost: string[] = [];
    audio.open({ lost: (message) => lost.push(message) });
    await expect(audio.request("list", {})).rejects.toThrow();
    await until(() => lost.length > 0, "the stopped heartbeat to be noticed");
    expect(lost).toHaveLength(1);
    expect(lost[0]).toStartWith("the audio process stopped answering");
    const child = launched[0];
    if (!child) throw new Error("no child was started");
    await until(() => !isAlive(child.pid), "the silent child to be killed");
  });

  it("kills a process whose device thread is stuck in the system audio", async () => {
    const { audio, launched } = supervised(["stalls", "answers"]);
    const lost: string[] = [];
    audio.open({ lost: (message) => lost.push(message) });
    await audio.request("list", {});
    await until(() => lost.length > 0, "the stall to be noticed");
    expect(lost[0]).toStartWith("the system audio stopped answering");
    const child = launched[0];
    if (!child) throw new Error("no child was started");
    await until(() => !isAlive(child.pid), "the stalled child to be killed");
  });

  it("starts a fresh process on the next request after one exits", async () => {
    const { audio, launched } = supervised(["dies-open", "answers"]);
    const lost: string[] = [];
    const failed = await openVoiceIo(audio, REQUEST, {
      onInput: () => {},
      onDeviceFallback: () => {},
      onError: () => {},
      onLost: (message) => lost.push(message),
    }).catch((error: unknown) => error);
    expect((failed as Error).message).toBe(
      "the audio process exited with 3 (fake audio process: the device went away)",
    );
    expect(audio.isRunning()).toBe(false);
    const io = await openVoiceIo(audio, REQUEST, {
      onInput: () => {},
      onDeviceFallback: () => {},
      onError: () => {},
      onLost: () => {},
    });
    expect(launched).toHaveLength(2);
    expect(io.outputRate).toBe(48_000);
    await io.stop();
  });

  it("waits for samples and rejects pre-mute frames during rapid reopening", async () => {
    const { audio } = supervised(["late-input"]);
    let frames = 0;
    const io = await openVoiceIo(audio, REQUEST, {
      onInput: () => frames++,
      onDeviceFallback: () => {},
      onError: () => {},
      onLost: () => {},
    });
    let ready = false;
    const first = io.openInput().then(() => {
      ready = true;
    });
    await io.clear();
    expect(ready).toBeFalse();
    const closing = io.closeInput();
    let resumed = false;
    const second = io.openInput().then(() => {
      resumed = true;
    });
    await Promise.all([closing, first]);
    await io.clear();
    expect(frames).toBe(0);
    expect(resumed).toBeFalse();
    await io.stop();
    await second;
  });

  it("carries microphone audio, speaker writes and the speaker's state", async () => {
    const { audio } = supervised(["answers"]);
    const heard: number[][] = [];
    const io = await openVoiceIo(audio, REQUEST, {
      onInput: (samples) => heard.push([...samples]),
      onDeviceFallback: () => {},
      onError: () => {},
      onLost: () => {},
    });
    await io.openInput();
    await until(() => heard.length > 0, "the microphone frame");
    expect(heard[0]).toEqual([0.5, -0.5]);
    expect(io.write(new Float32Array(480))).toBe(480);
    expect(io.queuedSamples()).toBeGreaterThanOrEqual(480);
    expect(io.write(new Float32Array(48_000))).toBe(48_000 - 480);
    expect(await io.clear()).toBe(0);
    await io.stop();
  });

  it("ends an idle process and starts another when it is needed again", async () => {
    const { audio, launched } = supervised(["answers"], { ...FAST, idleExitMs: 100 });
    await audio.request("list", {});
    await until(() => !audio.isRunning(), "the idle process to end");
    await audio.request("list", {});
    expect(launched).toHaveLength(2);
  });

  it("encodes PLAY flags, FLUSH frames, parses 28/38-byte STATUS, and gates SpeakerMirror on clears", () => {
    const play = playFrame(7, new Float32Array([0.25]), true, true);
    expect(play[4]).toBe(OutgoingKind.play);
    expect(play[9]).toBe(0b11);
    const flush = flushFrame(7);
    expect(flush[4]).toBe(OutgoingKind.flush);
    expect(new DataView(flush.buffer).getUint32(5, true)).toBe(7);

    const legacy = new Uint8Array(28);
    const legacyView = new DataView(legacy.buffer);
    legacyView.setUint32(0, 1, true);
    expect(speakerStatus(legacy)).toMatchObject({
      session: 1,
      underruns: 0,
      targetMs: 0,
      periodSamples: 0,
      rebuffering: false,
      listingStalledMs: 0,
    });

    const extended = new Uint8Array(42);
    const extView = new DataView(extended.buffer);
    extView.setUint32(0, 1, true);
    extView.setUint32(4, 0, true);
    extView.setUint32(28, 3, true);
    extView.setUint16(32, 180, true);
    extView.setUint16(34, 1024, true);
    extView.setUint16(36, 1, true);
    extView.setUint32(38, 12_500, true);
    const parsed = speakerStatus(extended);
    expect(parsed).toMatchObject({
      underruns: 3,
      targetMs: 180,
      periodSamples: 1024,
      rebuffering: true,
      listingStalledMs: 12_500,
    });

    const mirror = new SpeakerMirror(48_000);
    if (!parsed) throw new Error("expected parsed status");
    mirror.report(parsed);
    expect(mirror.isRebuffering()).toBe(true);
    expect(mirror.targetMs()).toBe(180);
    expect(mirror.periodSamples()).toBe(1024);
    expect(mirror.underruns()).toBe(3);

    mirror.cleared();
    expect(mirror.isRebuffering()).toBe(false);
    expect(mirror.targetMs()).toBe(0);
    expect(mirror.periodSamples()).toBe(0);
    expect(mirror.underruns()).toBe(3);

    mirror.report({ ...parsed, clears: 1 });
    expect(mirror.isRebuffering()).toBe(true);
    expect(mirror.targetMs()).toBe(180);
  });

  it("updates echoCancellation from a microphone object reply and ignores null", async () => {
    let replyValue: unknown = null;
    const fakeAudio = {
      open: () => ({ id: 1, release: () => {} }),
      request: async (method: string) => {
        if (method === "open") {
          return { inputRate: 48_000, outputRate: 48_000, echoCancellation: true };
        }
        if (method === "microphone") return replyValue;
        return null;
      },
      play: () => {},
      flush: () => {},
      isRunning: () => true,
    } as unknown as AudioProcess;
    const io = await openVoiceIo(
      fakeAudio,
      { echoCancellation: true, queueLimitMilliseconds: 1_000 },
      { onInput: () => {}, onDeviceFallback: () => {}, onError: () => {}, onLost: () => {} },
    );
    expect(io.echoCancellation).toBe(true);
    await io.closeInput();
    expect(io.echoCancellation).toBe(true);
    replyValue = { echoCancellation: false };
    await io.closeInput();
    expect(io.echoCancellation).toBe(false);
    await io.stop();
  });

  it("keeps an open session alive across a list timeout, avoids queuing repeated lists, and replaces the child after close", async () => {
    const { audio, launched } = supervised(["hangs-list"], {
      ...FAST,
      requestTimeoutMs: { ...FAST.requestTimeoutMs, list: 150 },
    });
    const lost: string[] = [];
    const io = await openVoiceIo(audio, REQUEST, {
      onInput: () => {},
      onDeviceFallback: () => {},
      onError: () => {},
      onLost: (message) => lost.push(message),
    });
    expect(io.write(new Float32Array(480))).toBe(480);

    // Concurrent calls share the single pending list request; after timeout, further calls fail at once.
    const first = audio.request("list", {});
    const second = audio.request("list", {});
    await expect(first).rejects.toThrow("did not answer list");
    await expect(second).rejects.toThrow("did not answer list");
    await expect(audio.request("list", {})).rejects.toThrow("device listing is busy");

    expect(audio.isRunning()).toBe(true);
    expect(lost).toEqual([]);
    expect(io.write(new Float32Array(240))).toBe(240);
    // Clear returns the fake process's list call counter: only one list frame was sent.
    expect(await io.clear()).toBe(1);

    await io.stop();
    await until(
      () => !audio.isRunning(),
      "the child with a hung listing to be replaced after close",
    );
    await expect(audio.request("list", {})).rejects.toThrow("did not answer list");
    expect(launched).toHaveLength(2);
    audio.stop();
  });

  it("ends the child when list times out with no session open", async () => {
    const { audio, launched } = supervised(["hangs-list"], {
      ...FAST,
      requestTimeoutMs: { ...FAST.requestTimeoutMs, list: 150 },
    });
    await expect(audio.request("list", {})).rejects.toThrow("did not answer list");
    expect(audio.isRunning()).toBe(false);
    await expect(audio.request("list", {})).rejects.toThrow("did not answer list");
    expect(launched).toHaveLength(2);
    audio.stop();
  });

  it("ignores listing thread stalls while a session is open and replaces the child after close", async () => {
    const { audio, launched } = supervised(["stalls-list"], FAST);
    const lost: string[] = [];
    const io = await openVoiceIo(audio, REQUEST, {
      onInput: () => {},
      onDeviceFallback: () => {},
      onError: () => {},
      onLost: (message) => lost.push(message),
    });
    // Wait well past stallLimitMs while heartbeats report listingStalledMs = 60_000.
    await Bun.sleep(FAST.stallLimitMs + 150);
    expect(audio.isRunning()).toBe(true);
    expect(lost).toEqual([]);
    expect(io.write(new Float32Array(480))).toBe(480);
    await expect(audio.request("list", {})).rejects.toThrow("device listing is busy");

    await io.stop();
    await until(() => !audio.isRunning(), "the child to be replaced once the session closes");
    expect(launched).toHaveLength(1);
    audio.stop();
  });

  it("retires a hung-listing child on release and before attaching a new session in open", async () => {
    const { audio, launched } = supervised(["stalls-list", "answers"], FAST);
    const first = audio.open({ lost: () => {} });
    await audio.request("open", { session: first.id, ...REQUEST });
    await Bun.sleep(FAST.stallLimitMs + 150);
    expect(audio.isRunning()).toBe(true);
    // Releasing the last session retires the poisoned child immediately.
    first.release();
    expect(audio.isRunning()).toBe(false);
    expect(launched).toHaveLength(1);

    // If a new session opens while the child already has a hung listing, open() retires it first.
    const { audio: openRace, launched: openRaceLaunched } = supervised(["stalls-list", "answers"], {
      ...FAST,
      watchIntervalMs: 60_000,
    });
    await openRace.request("open", { session: 99, ...REQUEST });
    await Bun.sleep(FAST.stallLimitMs + 150);
    expect(openRace.isRunning()).toBe(true);
    const sessionB = openRace.open({ lost: () => {} });
    expect(openRace.isRunning()).toBe(false);
    expect(openRaceLaunched).toHaveLength(1);
    await openRace.request("open", { session: sessionB.id, ...REQUEST });
    expect(openRaceLaunched).toHaveLength(2);
    sessionB.release();
    openRace.stop();
    audio.stop();
  });
});

describe("audio process and the cli's exit", () => {
  it("leaves no audio process behind when the cli exits, even one that ignores its stdin", async () => {
    const configDirectory = mkdtempSync(join(tmpdir(), "audio-process-exit-"));
    const cli = Bun.spawn([process.execPath, join(import.meta.dir, "exiting-cli.ts"), FAKE], {
      env: { ...process.env, NODE_ENV: "test", OTHERSIDE_CONFIG_DIR: configDirectory },
      stdout: "pipe",
      stderr: "inherit",
    });
    const output = await new Response(cli.stdout).text();
    expect(await cli.exited).toBe(0);
    const pid = Number(output.trim());
    expect(pid).toBeGreaterThan(1);
    await until(() => !isAlive(pid), "the audio process to end with the cli");
    removeScratch(configDirectory);
  });
});
