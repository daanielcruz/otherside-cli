import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { playbackReports } from "@/devtools/voice-playback.ts";
import type { CallPlaybackSetup, ReplyPlaybackStats } from "@/engine/voice/conversation/audio.ts";
import { resolveDuplex } from "@/engine/voice/conversation/duplex.ts";
import { CallClock, PacketOrder, ReplyTrace } from "@/engine/voice/conversation/playback-trace.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const VARIABLES = ["OTHERSIDE_VOICE_PLAYBACK_DIAG", "OTHERSIDE_DEBUG_LOG_DIR"] as const;
const saved = new Map(VARIABLES.map((name) => [name, process.env[name]]));
let root = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "voice-playback-"));
  process.env.OTHERSIDE_DEBUG_LOG_DIR = root;
  delete process.env.OTHERSIDE_VOICE_PLAYBACK_DIAG;
});

afterEach(() => {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeScratch(root);
});

const STATS: ReplyPlaybackStats = {
  ended: "drained",
  packets: 40,
  startLatencyMs: 80,
  underruns: 1,
  concealedUnderrun: 0,
  concealedLost: 1,
  skippedGaps: 0,
  late: 0,
  duplicate: 0,
  minQueuedMs: 0,
  maxQueuedMs: 120,
};

const CALL: CallPlaybackSetup = {
  startedAt: "2030-01-01T00:00:00.000Z",
  incoming: { encoding: "opus", sampleRate: 48_000 },
  output: {
    requestedId: null,
    device: { id: "output-default", name: "Built-in Speakers" },
    sampleRate: 48_000,
  },
  input: { sampleRate: 48_000 },
  duplex: resolveDuplex("full", true),
  resampler: { sourceRate: 48_000, targetRate: 48_000, passthrough: true },
};

function detail() {
  const clock = new CallClock(() => 0);
  return new ReplyTrace(clock, new PacketOrder(), 0, 2).finish();
}

const path = () => join(root, "global", "voice-playback.jsonl");

describe("the playout diagnostic's lines", () => {
  it("gives a conversation nothing to report to, and writes no file, while the diagnostic is off", () => {
    expect(playbackReports("Placeholder")).toBeNull();
    expect(existsSync(join(root, "global"))).toBe(false);
  });

  it("writes one line per kind, each with its kind, and the provider on the call's", () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_DIAG = "1";
    const reports = playbackReports("Placeholder");
    reports?.reportCall(CALL);
    reports?.reportPlayback(STATS, detail());
    reports?.reportPlayback(STATS, detail());
    const lines = readFileSync(path(), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.kind)).toEqual(["call", "reply", "reply"]);
    expect(lines[0]).toMatchObject({
      provider: "Placeholder",
      startedAt: CALL.startedAt,
      resampler: { passthrough: true },
    });
    expect(lines[1]).toMatchObject({ ...STATS, shortPackets: { count: 0 } });
    expect(Date.parse(lines[1].at)).not.toBeNaN();
  });
});
