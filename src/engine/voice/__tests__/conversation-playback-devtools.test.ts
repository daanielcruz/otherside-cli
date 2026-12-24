import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Session } from "@/engine/session/index.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import {
  type CallListener,
  type ConversationCall,
  type ConversationProvider,
} from "@/engine/voice/conversation/contract.ts";
import { heldConversation, holdConversation } from "@/engine/voice/conversation-holder.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const VARIABLES = [
  "OTHERSIDE_VOICE_PLAYBACK_DIAG",
  "OTHERSIDE_VOICE_PLAYBACK_TAP",
  "OTHERSIDE_DEBUG_LOG_DIR",
] as const;
const saved = new Map(VARIABLES.map((name) => [name, process.env[name]]));
let root = "";
let debugDirectory = "";
let tapDirectory = "";

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "voice-devtools-"));
  debugDirectory = join(root, "debug");
  tapDirectory = join(root, "tap");
  mkdirSync(tapDirectory);
  for (const name of VARIABLES) delete process.env[name];
  process.env.OTHERSIDE_DEBUG_LOG_DIR = debugDirectory;
});

afterEach(async () => {
  await heldConversation()?.conversation.stop();
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  removeScratch(root);
});

class SpeakingProvider implements ConversationProvider {
  readonly label = "Placeholder";
  readonly outgoing = { encoding: "opus" } as const;
  listener: CallListener | null = null;

  async open(listener: CallListener): Promise<ConversationCall> {
    this.listener = listener;
    return {
      sendAudio: () => {},
      answerWork: () => {},
      close: async () => {},
    };
  }

  speak(packets: number): void {
    const payload = new Uint8Array(Float32Array.from(tone(48_000, 20)).buffer);
    for (let sequence = 0; sequence < packets; sequence += 1) {
      this.listener?.onAudio({
        encoding: "opus",
        packet: { sequence, timestamp: sequence * 960, payload },
      });
    }
  }
}

async function callWithOneReply(): Promise<void> {
  const provider = new SpeakingProvider();
  const held = holdConversation({
    session: new Session("voice-devtools", root),
    component: new FakeAudioComponent(),
    provider,
    providerId: "anthropic",
    providerName: "Placeholder",
    delegate: { run: async () => {} },
    settings: {},
    onEvent: () => {},
  });
  await Bun.sleep(10);
  provider.speak(8);
  await held.end("stopped", "Placeholder ending.");
}

describe("a held conversation's playout devtools", () => {
  it("records nothing and creates no file with both variables unset", async () => {
    await callWithOneReply();
    expect(existsSync(debugDirectory)).toBe(false);
    expect(readdirSync(tapDirectory)).toEqual([]);
  });

  it("writes its call and reply lines with the diagnostic on, and keeps no audio", async () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_DIAG = "1";
    await callWithOneReply();
    const lines = readFileSync(join(debugDirectory, "global", "voice-playback.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(lines.map((line) => line.kind)).toEqual(["call", "reply"]);
    expect(lines[0]).toMatchObject({ provider: "Placeholder", incoming: { encoding: "opus" } });
    expect(lines[1]).toMatchObject({ ended: "closed", packets: 8 });
    expect(readdirSync(tapDirectory)).toEqual([]);
  });

  it("keeps the audio with the tap's variable alone, and writes no diagnostic", async () => {
    process.env.OTHERSIDE_VOICE_PLAYBACK_TAP = tapDirectory;
    await callWithOneReply();
    await Bun.sleep(50);
    expect(existsSync(debugDirectory)).toBe(false);
    const files = readdirSync(tapDirectory).sort();
    expect(files.map((file) => file.slice(file.lastIndexOf(".")))).toEqual([".f32", ".json"]);
    expect(readFileSync(join(tapDirectory, files[0] ?? "")).length).toBeGreaterThan(0);
  });
});
