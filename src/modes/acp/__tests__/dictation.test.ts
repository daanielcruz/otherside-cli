import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerWebSocket } from "bun";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import type {
  connectVoiceTranscriber,
  VoiceTranscriber,
  VoiceTranscriberCallbacks,
} from "@/engine/voice/index.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { VoiceProviderId } from "@/kernel/std/types/provider-ids.ts";
import { isRecord } from "@/kernel/std/value-guards.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import { AcpDictation } from "@/modes/acp/dictation.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolClient, ProtocolObject, ProtocolReply } from "@/modes/acp/protocol/types.ts";
import { closeProtocolPeers, type Frame, ProtocolPeer } from "./protocol-peer.ts";

class RecordingClient implements ProtocolClient {
  readonly updates: ProtocolObject[] = [];

  async notify(method: string, params: ProtocolObject): Promise<void> {
    if (method === "_otherside/dictation_update") this.updates.push(params);
  }

  async request(): Promise<unknown> {
    throw new Error("Dictation asks the client nothing.");
  }
}

class FakeTranscriber implements VoiceTranscriber {
  readonly sampleRate = 16_000;
  readonly sent: Buffer[] = [];
  cancelled = false;
  finishText = "";
  finishError: Error | null = null;

  send(chunk: Buffer): void {
    this.sent.push(chunk);
  }

  async finish(): Promise<string> {
    if (this.finishError) throw this.finishError;
    return this.finishText;
  }

  cancel(): void {
    this.cancelled = true;
  }
}

interface ConnectCall {
  provider: VoiceProviderId;
  callbacks: VoiceTranscriberCallbacks;
  signal: AbortSignal | undefined;
  language: string | null | undefined;
  resolve(transcriber: VoiceTranscriber): void;
  reject(error: Error): void;
}

let client: RecordingClient;
let dictation: AcpDictation;
let connects: ConnectCall[];

const fakeConnect: typeof connectVoiceTranscriber = (provider, callbacks, signal, options) =>
  new Promise((resolve, reject) => {
    connects.push({ provider, callbacks, signal, language: options?.language, resolve, reject });
  });

function configure(config: Record<string, unknown>): void {
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({ defaultProvider: "xai", defaultModel: "fixture-model", ...config }),
  );
}

function pcm(samples: number, value = 0): string {
  const bytes = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index++) bytes.writeInt16LE(value, index * 2);
  return bytes.toString("base64");
}

async function start(params: Frame = { provider: "xai" }): Promise<ProtocolObject> {
  const reply: ProtocolReply = await dictation.start(params);
  reply.afterResponse?.();
  if (!isRecord(reply.result)) throw new Error("Missing dictation");
  return reply.result;
}

/** The connect a started dictation is waiting on, once its transcriber has been asked for. */
async function pendingConnect(index = 0): Promise<ConnectCall> {
  for (let attempt = 0; attempt < 50 && !connects[index]; attempt++) await Bun.sleep(1);
  const call = connects[index];
  if (!call) throw new Error("The transcriber was never connected");
  return call;
}

async function connected(index = 0): Promise<{ call: ConnectCall; transcriber: FakeTranscriber }> {
  const call = await pendingConnect(index);
  const transcriber = new FakeTranscriber();
  call.resolve(transcriber);
  await Bun.sleep(0);
  return { call, transcriber };
}

async function refusal(work: Promise<unknown>): Promise<ProtocolError> {
  const error = await work.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof ProtocolError)) throw new Error(`Expected a refusal, got ${error}`);
  return error;
}

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
});

beforeEach(async () => {
  configure({});
  await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  await saveFor("codex", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  client = new RecordingClient();
  connects = [];
  dictation = new AcpDictation(client, fakeConnect);
});

afterEach(async () => {
  dictation.close();
  await deleteFor("xai");
  await deleteFor("codex");
});

describe("dictation stream", () => {
  test("replies ready with the rate and encoding before the transcriber connects", async () => {
    const ready = await start();
    expect(ready).toEqual({
      dictationId: expect.any(String),
      provider: "xai",
      label: "Grok",
      sampleRate: 16_000,
      encoding: "pcm_s16le",
      maxChunkBytes: 32_768,
    });
    expect((await pendingConnect()).provider).toBe("xai");
    expect((await start({ provider: "codex" })).sampleRate).toBe(24_000);
  });

  test("follows the agent's default provider when the caller names none", async () => {
    expect(await start({})).toMatchObject({ provider: "xai" });
  });

  test("routes the language the terminal would and tells the client about a clamp", async () => {
    configure({ language: "Klingon" });
    expect((await start()).notice).toBe(
      '"Klingon" is not a supported dictation language; using English.',
    );
    expect((await pendingConnect()).language).toBe("en");
  });

  test("holds audio sent before the transcriber connects and delivers it in order", async () => {
    const { dictationId } = await start();
    dictation.audio({ dictationId, audio: pcm(4, 1) });
    dictation.audio({ dictationId, audio: pcm(4, 2) });
    const { transcriber } = await connected();
    dictation.audio({ dictationId, audio: pcm(4, 3) });
    expect(transcriber.sent.map((chunk) => chunk.readInt16LE(0))).toEqual([1, 2, 3]);
  });

  test("publishes the transcriber's partial and committed text under the dictation id", async () => {
    const { dictationId } = await start();
    const { call } = await connected();
    call.callbacks.onInterim("hello");
    call.callbacks.onFinal("hello there");
    expect(client.updates).toEqual([
      { dictationId, update: { kind: "partial", text: "hello" } },
      { dictationId, update: { kind: "committed", text: "hello there" } },
    ]);
  });

  test("finishes with the final text, waiting for a transcriber still connecting", async () => {
    const { dictationId } = await start();
    dictation.audio({ dictationId, audio: pcm(160) });
    const finishing = dictation.finish({ dictationId });
    const call = await pendingConnect();
    const transcriber = new FakeTranscriber();
    transcriber.finishText = "  dictated text ";
    call.resolve(transcriber);
    expect(await finishing).toEqual({ text: "dictated text" });
    expect(transcriber.sent).toHaveLength(1);
    expect((await refusal(dictation.finish({ dictationId }))).data).toEqual({ reason: "ended" });
  });

  test("cancels without updates and drops the transcriber", async () => {
    const { dictationId } = await start();
    const { call, transcriber } = await connected();
    expect(dictation.cancel({ dictationId })).toEqual({});
    expect(transcriber.cancelled).toBe(true);
    expect(call.signal?.aborted).toBe(true);
    call.callbacks.onInterim("late");
    expect(client.updates).toEqual([]);
    expect((await refusal(dictation.finish({ dictationId }))).data).toEqual({ reason: "ended" });
  });

  test("cancels a dictation whose transcriber is still connecting", async () => {
    const { dictationId } = await start();
    const call = await pendingConnect();
    dictation.cancel({ dictationId });
    const transcriber = new FakeTranscriber();
    call.resolve(transcriber);
    await Bun.sleep(0);
    expect(transcriber.cancelled).toBe(true);
  });

  test("a second start cancels the first and tells its client", async () => {
    const first = await start();
    const { transcriber } = await connected();
    const second = await start();
    expect(transcriber.cancelled).toBe(true);
    expect(client.updates).toEqual([
      { dictationId: first.dictationId, update: { kind: "cancelled" } },
    ]);
    expect(second.dictationId).not.toBe(first.dictationId);
    dictation.audio({ dictationId: first.dictationId, audio: pcm(4) });
    expect(transcriber.sent).toEqual([]);
  });

  test("closing the connection cancels the dictation", async () => {
    await start();
    const { call, transcriber } = await connected();
    dictation.close();
    expect(transcriber.cancelled).toBe(true);
    expect(call.signal?.aborted).toBe(true);
  });
});

describe("dictation availability and failures", () => {
  test("says which provider would transcribe, or why none can", async () => {
    expect(await dictation.status({ provider: "xai" })).toEqual({
      available: true,
      provider: "xai",
      label: "Grok",
    });
    expect(await dictation.status({ provider: "deepseek" })).toEqual({
      available: false,
      reason: "noProvider",
      message: "DeepSeek has no dictation.",
    });
    expect(await dictation.status({ provider: "antigravity" })).toEqual({
      available: false,
      reason: "notSignedIn",
      message: "Antigravity is not signed in.",
      provider: "antigravity",
      label: "Antigravity",
    });
  });

  test("offers Anthropic dictation only to the subscription sign-in its transcriber accepts", async () => {
    const environment = {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      OTHERSIDE_ANTHROPIC_API_KEY: process.env.OTHERSIDE_ANTHROPIC_API_KEY,
    };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OTHERSIDE_ANTHROPIC_API_KEY;
    try {
      await saveFor("anthropic", { apiKey: "fixture-key" });
      const keyRefusal = {
        available: false,
        reason: "notSignedIn",
        message: "Anthropic dictation needs the subscription sign-in; an API key cannot dictate.",
        provider: "anthropic",
        label: "Anthropic",
      };
      expect(await dictation.status({ provider: "anthropic" })).toEqual(keyRefusal);
      const refused = await refusal(dictation.start({ provider: "anthropic" }));
      expect({ message: refused.message, data: refused.data }).toEqual({
        message: keyRefusal.message,
        data: { reason: "notSignedIn" },
      });
      expect(connects).toEqual([]);

      await saveFor("anthropic", {
        accessToken: "fixture",
        refreshToken: "fixture",
        expiresAt: 4e12,
      });
      expect(await dictation.status({ provider: "anthropic" })).toEqual({
        available: true,
        provider: "anthropic",
        label: "Anthropic",
      });
      process.env.ANTHROPIC_API_KEY = "fixture-environment-key";
      expect(await dictation.status({ provider: "anthropic" })).toEqual(keyRefusal);
    } finally {
      for (const [name, value] of Object.entries(environment)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await deleteFor("anthropic");
    }
  });

  test("never falls back to another provider when the chosen one is off or signed out", async () => {
    configure({ voiceProvider: "off" });
    const off = await refusal(dictation.start({ provider: "xai" }));
    expect({ code: off.code, message: off.message, data: off.data }).toEqual({
      code: -32602,
      message: "Dictation is turned off.",
      data: { reason: "noProvider" },
    });
    configure({ voiceProvider: "antigravity" });
    const signedOut = await refusal(dictation.start({ provider: "xai" }));
    expect(signedOut.data).toEqual({ reason: "notSignedIn" });
    expect(connects).toEqual([]);
  });

  test("ends the dictation when the transcriber cannot connect", async () => {
    const { dictationId } = await start();
    (await pendingConnect()).reject(new Error("Fixture provider refused the connection"));
    await Bun.sleep(0);
    expect(client.updates).toEqual([
      {
        dictationId,
        update: {
          kind: "failed",
          reason: "providerFailed",
          message: "Fixture provider refused the connection",
        },
      },
    ]);
  });

  test("ends the dictation when the provider reports an error mid-stream", async () => {
    const { dictationId } = await start();
    const { call, transcriber } = await connected();
    call.callbacks.onError("Fixture transcription failed");
    expect(client.updates.at(-1)).toEqual({
      dictationId,
      update: { kind: "failed", reason: "providerFailed", message: "Fixture transcription failed" },
    });
    expect(transcriber.cancelled).toBe(true);
  });

  test("reports a provider refusal at finish with the provider's message", async () => {
    const { dictationId } = await start();
    const { transcriber } = await connected();
    transcriber.finishError = new Error("Fixture provider closed the stream");
    const error = await refusal(dictation.finish({ dictationId }));
    expect({ code: error.code, message: error.message, data: error.data }).toEqual({
      code: -32603,
      message: "Fixture provider closed the stream",
      data: { reason: "providerFailed" },
    });
  });

  test("reports no speech only after more than two seconds of audio", async () => {
    const short = await start();
    await connected(0);
    dictation.audio({ dictationId: short.dictationId, audio: pcm(16_000) });
    expect(await dictation.finish({ dictationId: short.dictationId })).toEqual({ text: "" });

    const long = await start();
    await connected(1);
    for (let second = 0; second < 3; second++)
      for (let chunk = 0; chunk < 2; chunk++)
        dictation.audio({ dictationId: long.dictationId, audio: pcm(8_000) });
    const error = await refusal(dictation.finish({ dictationId: long.dictationId }));
    expect({ message: error.message, data: error.data }).toEqual({
      message: "No speech detected.",
      data: { reason: "noSpeech" },
    });
  });

  test("ends the dictation on audio that is not whole PCM16 samples", async () => {
    const { dictationId } = await start();
    dictation.audio({ dictationId, audio: Buffer.from([1, 2, 3]).toString("base64") });
    expect(client.updates).toEqual([
      {
        dictationId,
        update: {
          kind: "failed",
          reason: "invalidAudio",
          message: "The audio is not PCM16 in chunks the agent accepts.",
        },
      },
    ]);
  });

  test("ends the dictation when the transcriber outlasts the audio it may hold", async () => {
    const { dictationId } = await start();
    for (let chunk = 0; chunk < 31 * 2; chunk++)
      dictation.audio({ dictationId, audio: pcm(8_000) });
    expect(client.updates).toEqual([
      {
        dictationId,
        update: {
          kind: "failed",
          reason: "providerFailed",
          message: "Grok did not start transcribing.",
        },
      },
    ]);
  });
});

describe("dictation over the wire", () => {
  let audioBytes = 0;
  let closedSockets = 0;
  let root = "";
  let devtools = "";
  const voice = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, server) {
      return server.upgrade(request) ? undefined : new Response("upgrade", { status: 426 });
    },
    websocket: {
      open(socket: ServerWebSocket<unknown>) {
        socket.send(JSON.stringify({ type: "transcript.created" }));
      },
      message(socket, message) {
        if (typeof message !== "string") {
          audioBytes += message.byteLength;
          socket.send(JSON.stringify({ type: "transcript.partial", text: "fixture words" }));
          return;
        }
        if (JSON.parse(message).type === "audio.done")
          socket.send(JSON.stringify({ type: "transcript.done", text: "fixture words spoken" }));
      },
      close() {
        closedSockets += 1;
      },
    },
  });

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "fixture-acp-dictation-"));
    devtools = join(root, "devtools.json");
    writeFileSync(
      devtools,
      JSON.stringify({
        version: 1,
        providers: { xai: { voice: `ws://127.0.0.1:${voice.port}/v1/stt` } },
      }),
    );
  });

  afterEach(async () => {
    await closeProtocolPeers();
  });

  afterAll(() => {
    voice.stop(true);
    removeScratch(root);
  });

  function updates(peer: ProtocolPeer): Frame[] {
    return peer.frames.flatMap((frame) =>
      frame.method === "_otherside/dictation_update" && isRecord(frame.params)
        ? [frame.params]
        : [],
    );
  }

  for (const version of [1, 2]) {
    test(`v${version} advertises dictation`, async () => {
      const peer = new ProtocolPeer();
      const initialized = await peer.initialize(version);
      const capabilities = version === 1 ? initialized.agentCapabilities : initialized.capabilities;
      expect(capabilities).toMatchObject({ _meta: { "otherside/dictation": true } });
    });
  }

  test("streams audio to the provider's transcriber and returns its final text", async () => {
    const peer = new ProtocolPeer({}, { OTHERSIDE_DEVTOOLS_CONFIG: devtools });
    await peer.initialize();
    expect(await peer.result("_otherside/dictation_status", { provider: "xai" })).toEqual({
      available: true,
      provider: "xai",
      label: "Grok",
    });
    const ready = await peer.result("_otherside/dictation_start", { provider: "xai" });
    peer.notify("_otherside/dictation_audio", { dictationId: ready.dictationId, audio: pcm(1600) });
    await peer.wait(
      (frame) =>
        frame.method === "_otherside/dictation_update" &&
        isRecord(frame.params) &&
        isRecord(frame.params.update) &&
        frame.params.update.kind === "partial",
    );
    expect(
      await peer.result("_otherside/dictation_finish", { dictationId: ready.dictationId }),
    ).toEqual({
      text: "fixture words spoken",
    });
    expect(audioBytes).toBe(3200);
    expect(updates(peer)).toContainEqual({
      dictationId: ready.dictationId,
      update: { kind: "partial", text: "fixture words" },
    });
  });

  test("closing the connection closes the provider's stream", async () => {
    const peer = new ProtocolPeer({}, { OTHERSIDE_DEVTOOLS_CONFIG: devtools });
    await peer.initialize();
    const before = closedSockets;
    const ready = await peer.result("_otherside/dictation_start", { provider: "xai" });
    peer.notify("_otherside/dictation_audio", { dictationId: ready.dictationId, audio: pcm(160) });
    await peer.wait((frame) => frame.method === "_otherside/dictation_update");
    await peer.close();
    for (let attempt = 0; attempt < 100 && closedSockets === before; attempt++) await Bun.sleep(10);
    expect(closedSockets).toBe(before + 1);
  });
});
