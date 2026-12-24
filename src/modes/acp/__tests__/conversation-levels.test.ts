import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import { heldConversation } from "@/engine/voice/conversation-holder.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import {
  registerConversationTurnFixture,
  removeConversationTurnFixture,
  TURN_MODEL,
} from "./conversation-turn-fixture.ts";
import { ConversationClient, ScriptedVoice } from "./conversation-voice-fixture.ts";

const startCwd = process.cwd();
const SNAPSHOT_KEYS = [
  "state",
  "words",
  "startedAt",
  "microphone",
  "speaker",
  "takingTurns",
  "speed",
  "provider",
  "notice",
];
let root = "";
let client: ConversationClient;
let server: AcpServer;
let voice: ScriptedVoice;
let component: FakeAudioComponent;
let snapshots: Array<{ state: ProtocolObject; at: number }> = [];

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
  registerAllBuiltins();
  registerConversationTurnFixture();
});

afterEach(async () => {
  jest.useRealTimers();
  await server.close();
  await heldConversation()?.conversation.stop();
  await deleteFor("codex");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => {
  process.chdir(startCwd);
  removeConversationTurnFixture();
});

async function call(method: string, params?: unknown): Promise<ProtocolObject> {
  const reply = await server.request(method, params);
  reply.afterResponse?.();
  return reply.result as ProtocolObject;
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let elapsed = 0; elapsed < 1_000; elapsed += 5) {
    if (condition()) return;
    await Promise.resolve();
    jest.advanceTimersByTime(5);
  }
  throw new Error(`${what} did not happen in time`);
}

/** A conversation going, listening, on a fake microphone and speaker. */
async function listening(extra: ProtocolObject = {}): Promise<ProtocolObject> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-voice-levels-"));
  const workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "codex", defaultModel: TURN_MODEL, memoryRecall: false }),
  );
  await saveFor("codex", {
    accessToken: "fixture",
    refreshToken: "fixture",
    accountId: "fixture-account",
    expiresAt: 4e12,
  });
  process.chdir(workspace);
  voice = new ScriptedVoice();
  component = new FakeAudioComponent();
  client = new ConversationClient();
  snapshots = [];
  const notify = client.notify;
  client.notify = (method, params) => {
    if (method === "_otherside/conversation_changed")
      snapshots.push({ state: params.state as ProtocolObject, at: Date.now() });
    return notify(method, params);
  };
  server = new AcpServer(client, {
    conversation: { component: () => component, provider: async () => voice },
  });
  await call("initialize", { protocolVersion: 2 });
  const { sessionId } = await call("session/new", { cwd: workspace, mcpServers: [] });
  jest.useFakeTimers();
  const started = await call("_otherside/conversation_start", { sessionId, ...extra });
  await until(() => snapshots.some((entry) => entry.state.state === "listening"), "listening");
  await until(() => component.io.inputOpen, "the microphone");
  return started;
}

/** A voice whose level is `level`: a tone at a fifth of it in RMS. */
function voiceAt(level: number, sampleRate: number, milliseconds: number): Float32Array {
  return tone(sampleRate, milliseconds).map((sample) => sample * (level / 5) * 2 * Math.SQRT2);
}

function pcm16(samples: Float32Array): Uint8Array {
  return new Uint8Array(Int16Array.from(samples, (sample) => sample * 32_767).buffer);
}

/** The microphone hears `level` in 20 ms frames for `milliseconds`, on the test clock. */
function speakFor(level: number, milliseconds: number): void {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 20) {
    component.io.speak(voiceAt(level, 48_000, 20));
    jest.advanceTimersByTime(20);
  }
}

function levelsOf(entries: typeof snapshots): Array<{ microphone: number; output: number }> {
  return entries.map((entry) => entry.state.levels as { microphone: number; output: number });
}

describe("each voice's level for a client that asked", () => {
  test("a client that did not ask gets the snapshots it always got, and none for sound", async () => {
    const started = await listening();
    expect(Object.keys(started.state as ProtocolObject)).toEqual(SNAPSHOT_KEYS);
    const before = snapshots.length;
    for (const entry of snapshots) expect(Object.keys(entry.state)).toEqual(SNAPSHOT_KEYS);
    voice.play(pcm16(voiceAt(0.4, 24_000, 200)));
    component.io.play(960);
    speakFor(0.4, 200);
    expect(snapshots.slice(before).map((entry) => entry.state.state)).toEqual(["speaking"]);
  });

  test("the microphone's level follows what is sent, about 30 times a second, then stops", async () => {
    const started = await listening({ levels: true });
    expect(started.state).toMatchObject({ level: 0, levels: { microphone: 0, output: 0 } });
    expect(Object.keys(started.state as ProtocolObject)).toEqual([
      ...SNAPSHOT_KEYS,
      "level",
      "levels",
    ]);

    const from = snapshots.length;
    const speaking = Date.now();
    speakFor(0.4, 400);
    const moving = snapshots.slice(from).filter((entry) => entry.at > speaking + 60);
    expect(levelsOf(moving).every((levels) => levels.microphone === 0.4)).toBe(true);
    expect(levelsOf(moving).every((levels) => levels.output === 0)).toBe(true);
    expect(moving.length).toBeGreaterThanOrEqual(7);
    const gaps = moving.slice(1).map((entry, index) => entry.at - (moving[index]?.at ?? 0));
    expect(gaps.toSorted((a, b) => a - b)[Math.floor(gaps.length / 2)]).toBeLessThan(45);

    speakFor(0, 120);
    await until(() => levelsOf(snapshots).at(-1)?.microphone === 0, "the fall to silence");
    const silent = snapshots.length;
    jest.advanceTimersByTime(300);
    expect(snapshots.length).toBe(silent);
    expect(levelsOf(snapshots.slice(-1))).toEqual([{ microphone: 0, output: 0 }]);
  }, 15_000);

  test("the model's level follows what the speaker plays, not what arrives", async () => {
    await listening({ levels: true });
    voice.play(pcm16(voiceAt(0.4, 24_000, 300)));
    expect(component.io.queuedSamples()).toBeGreaterThan(10_000);
    const arrived = snapshots.length;
    jest.advanceTimersByTime(150);
    const queued = snapshots.slice(arrived);
    expect(queued.map((entry) => entry.state.state)).toEqual(["speaking"]);
    expect(levelsOf(queued)).toEqual([{ microphone: 0, output: 0 }]);

    component.io.play(960);
    jest.advanceTimersByTime(65);
    expect(levelsOf(snapshots).at(-1)?.output).toBeCloseTo(0.4, 1);
    expect(levelsOf(snapshots).at(-1)?.microphone).toBe(0);

    component.io.play(component.io.queuedSamples() + 480);
    jest.advanceTimersByTime(65);
    expect(levelsOf(snapshots).at(-1)?.output).toBe(0);
    const quiet = snapshots.length;
    jest.advanceTimersByTime(200);
    expect(snapshots.length).toBe(quiet);
  }, 15_000);
});
