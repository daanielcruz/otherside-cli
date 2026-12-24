import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrapLlmApiRegistry, registerAllProviders } from "@/engine/providers/bootstrap.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import { FakeAudioComponent } from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import { heldConversation, NEXT_CALL_SETTINGS_NOTICE } from "@/engine/voice/conversation-holder.ts";
import { WORK_CANCELLED } from "@/engine/voice/spoken-work.ts";
import { loadConfigSync } from "@/kernel/config/config.ts";
import { configRoot } from "@/kernel/std/fs/paths.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";
import { deleteFor, saveFor } from "@/kernel/storage/credentials.ts";
import { NO_AUDIO } from "@/modes/acp/conversation.ts";
import { ProtocolError } from "@/modes/acp/protocol/errors.ts";
import type { ProtocolObject } from "@/modes/acp/protocol/types.ts";
import { AcpServer } from "@/modes/acp/server.ts";
import {
  registerConversationTurnFixture,
  removeConversationTurnFixture,
  TURN_MODEL,
} from "./conversation-turn-fixture.ts";
import { ConversationClient, ScriptedVoice } from "./conversation-voice-fixture.ts";

const startCwd = process.cwd();
const CODEX = { id: "codex", name: "Codex" };
const ANTHROPIC = { id: "anthropic", name: "Anthropic" };
const ANTIGRAVITY = { id: "antigravity", name: "Antigravity" };
const GEMINI_SPEEDS = [0.75, 1, 1.25, 1.5];

let root = "";
let workspace = "";
let client: ConversationClient;
let server: AcpServer;
let component: FakeAudioComponent | null;
let voice: ScriptedVoice;
let opened: ProviderId[] = [];

beforeAll(() => {
  bootstrapLlmApiRegistry();
  registerAllProviders();
  registerAllBuiltins();
  registerConversationTurnFixture();
});

afterEach(async () => {
  await server.close();
  await heldConversation()?.conversation.stop();
  await deleteFor("xai");
  await deleteFor("codex");
  await deleteFor("antigravity");
  process.chdir(startCwd);
  removeScratch(root);
});

afterAll(() => {
  process.chdir(startCwd);
  removeConversationTurnFixture();
});

interface Opening {
  provider?: "xai" | "codex" | "antigravity";
  signedIn?: Array<"codex" | "antigravity">;
  audio?: FakeAudioComponent | null;
  version?: 1 | 2;
}

/** A connection on a fake microphone and speaker with one open session. */
async function open(options: Opening = {}): Promise<string> {
  root = mkdtempSync(join(tmpdir(), "fixture-acp-voice-"));
  workspace = join(root, "workspace");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(configRoot(), { recursive: true });
  writeFileSync(
    join(configRoot(), "settings.json"),
    JSON.stringify({
      defaultProvider: options.provider ?? "codex",
      defaultModel: TURN_MODEL,
      defaultMode: "default",
      memoryRecall: false,
    }),
  );
  await saveFor("xai", { accessToken: "fixture", refreshToken: "fixture", expiresAt: 4e12 });
  for (const provider of options.signedIn ?? ["codex"]) {
    if (provider === "codex")
      await saveFor("codex", {
        accessToken: "fixture",
        refreshToken: "fixture",
        accountId: "fixture-account",
        expiresAt: 4e12,
      });
    else
      await saveFor("antigravity", {
        accessToken: "fixture",
        refreshToken: "fixture",
        expiresAt: 4e12,
      });
  }
  process.chdir(workspace);
  component = options.audio === undefined ? new FakeAudioComponent() : options.audio;
  voice = new ScriptedVoice();
  opened = [];
  client = new ConversationClient();
  server = new AcpServer(client, {
    conversation: {
      component: () => component,
      provider: async (provider) => {
        opened.push(provider);
        return voice;
      },
    },
  });
  await call("initialize", { protocolVersion: options.version ?? 2 });
  return newSession();
}

async function newSession(): Promise<string> {
  const created = (await call("session/new", { cwd: workspace, mcpServers: [] })) as ProtocolObject;
  return created.sessionId as string;
}

async function call(method: string, params?: unknown): Promise<ProtocolObject> {
  const reply = await server.request(method, params);
  reply.afterResponse?.();
  return reply.result as ProtocolObject;
}

/** The client runs a request of the voice model as a prompt of the session, as it would a typed one. */
function promptFor(sessionId: string, text: string, workId: unknown): Promise<ProtocolObject> {
  return call("session/prompt", {
    sessionId,
    prompt: [{ type: "text", text }],
    _meta: { "otherside/voiceWork": workId },
  });
}

async function refusal(method: string, params: unknown): Promise<ProtocolError> {
  try {
    await server.request(method, params);
  } catch (error) {
    if (error instanceof ProtocolError) return error;
    throw error;
  }
  throw new Error(`${method} was not refused`);
}

async function until(condition: () => boolean, what: string, timeout = 5_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

function sent(method: string): ProtocolObject[] {
  return client.log.received(`_otherside/${method}`);
}

function states(): string[] {
  return sent("conversation_changed").map(
    (change) => (change.state as ProtocolObject).state as string,
  );
}

function lastState(): ProtocolObject {
  return sent("conversation_changed").at(-1)?.state as ProtocolObject;
}

async function startOn(sessionId: string, extra: ProtocolObject = {}): Promise<ProtocolObject> {
  const started = await call("_otherside/conversation_start", { sessionId, ...extra });
  await until(() => voice.listener !== null, "the call");
  await until(() => states().includes("listening"), "listening");
  return started;
}

describe("ACP spoken conversation with agent-owned audio", () => {
  for (const version of [1, 2] as const) {
    test(`v${version} offers conversation audio only with the audio component`, async () => {
      await open({ version, audio: null });
      await server.close();
      component = new FakeAudioComponent();
      server = new AcpServer(client, {
        conversation: { component: () => component, provider: async () => voice },
      });
      const withAudio = await call("initialize", { protocolVersion: version });
      const capabilities = version === 1 ? withAudio.agentCapabilities : withAudio.capabilities;
      expect(capabilities).toMatchObject({
        _meta: { "otherside/conversation": true, "otherside/conversationAudio": true },
      });
      await server.close();
      server = new AcpServer(client, {
        conversation: { component: () => null, provider: async () => voice },
      });
      const without = await call("initialize", { protocolVersion: version });
      const meta = (
        (version === 1 ? without.agentCapabilities : without.capabilities) as ProtocolObject
      )._meta as ProtocolObject;
      expect(meta["otherside/conversation"]).toBe(true);
      expect(meta["otherside/conversationAudio"]).toBeUndefined();
    });
  }

  test("status says whether audio can open and which speeds the provider offers", async () => {
    const sessionId = await open({ provider: "codex", signedIn: ["codex", "antigravity"] });
    const ready = await call("_otherside/conversation_status", { sessionId });
    expect(ready).toEqual({
      available: true,
      audio: true,
      provider: CODEX,
      reason: "session",
      controls: { speeds: [] },
    });

    await server.close();
    writeFileSync(
      join(configRoot(), "settings.json"),
      JSON.stringify({ defaultProvider: "xai", defaultModel: TURN_MODEL }),
    );
    component = null;
    server = new AcpServer(client, {
      conversation: { component: () => component, provider: async () => voice },
    });
    await call("initialize", { protocolVersion: 2 });
    const other = await newSession();
    const confirmation = await call("_otherside/conversation_status", { sessionId: other });
    expect(confirmation).toEqual({
      available: true,
      audio: false,
      message: NO_AUDIO,
      confirmation: {
        question:
          "xAI cannot hold a spoken conversation. Use Antigravity for spoken conversations from now on?",
        candidates: [
          { ...ANTIGRAVITY, speeds: GEMINI_SPEEDS },
          { ...CODEX, speeds: [] },
        ],
      },
    });
  });

  test("a start is refused in a sentence: no audio, nothing signed in, a confirmation owed, devices that fail", async () => {
    const noAudio = await open({ audio: null });
    const refusedAudio = await refusal("_otherside/conversation_start", { sessionId: noAudio });
    expect([refusedAudio.code, refusedAudio.message, refusedAudio.data]).toEqual([
      -32602,
      NO_AUDIO,
      { reason: "noAudio" },
    ]);
    await server.close();
    await deleteFor("codex");

    component = new FakeAudioComponent();
    server = new AcpServer(client, {
      conversation: { component: () => component, provider: async () => voice },
    });
    await call("initialize", { protocolVersion: 2 });
    const unsigned = await newSession();
    const nobody = await refusal("_otherside/conversation_start", { sessionId: unsigned });
    expect([nobody.message, nobody.data]).toEqual([
      "Spoken conversation needs Anthropic, Antigravity, or Codex signed in.",
      { reason: "unavailable", capable: [ANTHROPIC, ANTIGRAVITY, CODEX] },
    ]);

    await saveFor("codex", {
      accessToken: "fixture",
      refreshToken: "fixture",
      accountId: "fixture-account",
      expiresAt: 4e12,
    });
    writeFileSync(
      join(configRoot(), "settings.json"),
      JSON.stringify({ defaultProvider: "xai", defaultModel: TURN_MODEL }),
    );
    const onXai = await newSession();
    const owed = await refusal("_otherside/conversation_start", { sessionId: onXai });
    expect([owed.message, owed.data]).toEqual([
      "Confirm which provider holds spoken conversations.",
      { reason: "confirmationRequired", candidates: [{ ...CODEX, speeds: [] }] },
    ]);
    expect(loadConfigSync().jobs?.voiceConversation).toBeUndefined();

    const broken = new FakeAudioComponent();
    broken.openVoiceIo = async () => {
      throw new Error("the output device is gone");
    };
    component = broken;
    const devices = await refusal("_otherside/conversation_start", {
      sessionId: onXai,
      confirmedProvider: "codex",
    });
    expect([devices.message, devices.data]).toEqual([
      "The microphone or speaker could not be opened: the output device is gone.",
      { reason: "devices" },
    ]);
    expect(heldConversation()).toBeNull();
    expect(sent("conversation_ended")).toEqual([]);
  });

  test("a confirmed start saves the choice, announces it as a setting, and starts on it", async () => {
    const sessionId = await open({ provider: "xai" });
    await call("_otherside/settings");
    const seen = client.log.changes().length;
    const started = await call("_otherside/conversation_start", {
      sessionId,
      confirmedProvider: "codex",
    });
    expect(started).toMatchObject({ provider: CODEX, reason: "fallback" });
    expect(opened).toEqual(["codex"]);
    expect(loadConfigSync().jobs?.voiceConversation).toEqual(["session", "codex"]);
    const changed = (
      (await client.log.nextChange(seen)) as { settings: { id: string; uses?: unknown }[] }
    ).settings.find((setting) => setting.id === "job.voiceConversation");
    expect(changed?.uses).toMatchObject({ index: 1, target: { label: "Codex" } });
  });

  test("one conversation per agent: a second start, on any session, is busy", async () => {
    const first = await open();
    const second = await newSession();
    await startOn(first);
    const busy = await refusal("_otherside/conversation_start", { sessionId: second });
    expect([busy.message, busy.data]).toEqual([
      "A spoken conversation is already running in this agent.",
      { reason: "busy", sessionId: first },
    ]);
  });

  test("reports each state, the forming words and each finished turn, through to the end", async () => {
    const sessionId = await open();
    const started = await call("_otherside/conversation_start", { sessionId });
    expect(started).toMatchObject({
      provider: CODEX,
      reason: "session",
      state: {
        state: "connecting",
        words: "Connecting",
        startedAt: null,
        microphone: "closed",
        speaker: "on",
        takingTurns: false,
        speed: null,
        provider: CODEX,
        notice: null,
      },
    });
    expect(started.state).not.toHaveProperty("level");
    const conversationId = started.conversationId as string;
    await until(() => states().includes("listening"), "listening");
    expect(lastState()).toMatchObject({ words: "Listening", microphone: "open" });
    expect(typeof lastState().startedAt).toBe("number");

    voice.say("user", "turn_user_1", "What is", false);
    voice.say("user", "turn_user_1", "What is this project?", true);
    voice.say("model", "turn_model_1", "It is", false);
    await until(() => states().includes("speaking"), "speaking");
    expect(lastState().words).toBe("Codex is speaking");
    voice.say("user", "turn_user_2", "Wait", false);
    voice.say("model", "turn_model_1", "It is a placeholder", true);
    await until(() => states().at(-1) === "listening", "listening again");
    expect(sent("conversation_caption")).toEqual([
      { conversationId, speaker: "user", turnId: "turn_user_1", text: "What is" },
      { conversationId, speaker: "model", turnId: "turn_model_1", text: "It is" },
      { conversationId, speaker: "user", turnId: "turn_user_2", text: "Wait" },
    ]);
    expect(sent("conversation_turn")).toEqual([
      { conversationId, speaker: "user", turnId: "turn_user_1", text: "What is this project?" },
      {
        conversationId,
        speaker: "model",
        turnId: "turn_model_1",
        text: "It is a placeholder",
        interrupted: true,
      },
    ]);

    voice.listener?.onSignal({
      kind: "usage",
      usage: { audioMilliseconds: 1_000, limit: { status: "near", resetSeconds: 600 } },
    });
    await until(() => lastState().notice !== null, "the usage notice");
    expect(lastState().notice).toBe("Voice usage limit: near, resets in 10 min");

    expect(await call("_otherside/conversation_stop", { conversationId })).toEqual({});
    expect(states().at(-1)).toBe("ended");
    expect(lastState()).toMatchObject({ state: "ended", microphone: "closed" });
    expect(sent("conversation_ended")).toEqual([
      { conversationId, sessionId, cause: "stopped", message: "Spoken conversation ended." },
    ]);
    expect(sent("conversation_changed").every((change) => change.sessionId === sessionId)).toBe(
      true,
    );
  });

  test("the microphone, the speaker, the speed and silence, each answered with the new state", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    const conversationId = started.conversationId as string;
    const io = (component as FakeAudioComponent).io;

    const muted = await call("_otherside/conversation_update", {
      conversationId,
      microphone: "muted",
    });
    expect(muted).toMatchObject({ microphone: "muted", words: "Microphone muted" });
    expect(io.inputOpen).toBe(false);
    const capture = Promise.withResolvers<void>();
    const openInput = io.openInput.bind(io);
    io.openInput = async () => {
      await openInput();
      await capture.promise;
    };
    expect(
      await call("_otherside/conversation_update", { conversationId, microphone: "open" }),
    ).toMatchObject({ state: "connecting", microphone: "closed" });
    expect(io.inputOpen).toBe(true);
    capture.resolve();
    await until(() => lastState().microphone === "open", "the first microphone frame");
    expect(lastState()).toMatchObject({ state: "listening", microphone: "open" });

    voice.say("model", "turn_model_1", "Counting", false);
    voice.play();
    expect(io.queuedSamples()).toBeGreaterThan(0);
    const textLead = await call("_otherside/conversation_update", {
      conversationId,
      speaker: "off",
    });
    expect(textLead).toMatchObject({
      state: "speaking",
      speaker: "off",
      words: "Codex is answering in text",
    });
    expect(io.queuedSamples()).toBe(0);
    voice.play();
    expect(io.queuedSamples()).toBe(0);
    voice.say("model", "turn_model_1", "Counting one two", true);
    voice.say("model", "turn_model_2", "Printed, not heard.", true);
    voice.play();
    expect(io.queuedSamples()).toBe(0);
    expect(sent("conversation_turn").map((turn) => turn.text)).toEqual([
      "Counting one two",
      "Printed, not heard.",
    ]);

    await call("_otherside/conversation_update", { conversationId, speaker: "on" });
    voice.say("model", "turn_model_3", "Heard again", false);
    voice.play();
    expect(io.queuedSamples()).toBeGreaterThan(0);
    const silenced = await call("_otherside/conversation_update", {
      conversationId,
      silence: true,
    });
    expect(io.queuedSamples()).toBe(0);
    expect(silenced).toMatchObject({ state: "listening" });

    const speed = await refusal("_otherside/conversation_update", { conversationId, speed: 1.5 });
    expect([speed.code, speed.message, speed.data]).toEqual([
      -32602,
      "Codex does not offer that speed.",
      { reason: "speed", speeds: [] },
    ]);
    expect(voice.call.speeds).toEqual([]);
  });

  test("a provider with speeds takes one of them, and refuses any other", async () => {
    const sessionId = await open({ provider: "antigravity", signedIn: ["antigravity"] });
    const started = await startOn(sessionId);
    const conversationId = started.conversationId as string;
    expect(started.state).toMatchObject({ speed: 1, provider: ANTIGRAVITY });
    const faster = await call("_otherside/conversation_update", { conversationId, speed: 1.5 });
    expect(faster).toMatchObject({ speed: 1.5 });
    expect(voice.call.speeds).toEqual([1.5]);
    const refused = await refusal("_otherside/conversation_update", { conversationId, speed: 3 });
    expect([refused.message, refused.data]).toEqual([
      "Antigravity does not offer that speed.",
      { reason: "speed", speeds: GEMINI_SPEEDS },
    ]);
  });

  test("work goes to the client, runs as its prompt marked spoken, and the answer goes back to the voice", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    const conversationId = started.conversationId as string;
    voice.work("item_work_1", "!ls the project");
    await until(() => sent("conversation_work").length === 1, "the work request");
    const [work] = sent("conversation_work");
    expect(work).toEqual({ conversationId, workId: expect.any(String), text: "!ls the project" });
    await until(() => states().at(-1) === "working", "working");
    expect(lastState().words).toBe("Working on your request");

    expect(await promptFor(sessionId, "!ls the project", work?.workId)).toEqual({});
    await until(
      () => voice.answersTo("item_work_1").some((reply) => reply.kind === "final"),
      "the answer",
    );
    expect(voice.answersTo("item_work_1").at(-1)).toEqual({
      kind: "final",
      text: "Done: !ls the project",
    });
    expect(voice.answersTo("item_work_1").filter((reply) => reply.kind === "step")[0]).toEqual({
      kind: "step",
      step: { kind: "accepted" },
    });
    const opened = server as unknown as {
      sessions: { get(id: string): { session: { records: ProtocolObject[] } } };
    };
    const records = opened.sessions.get(sessionId).session.records;
    expect(records.find((record) => record.fromVoice === true)).toMatchObject({
      content: "!ls the project",
      fromVoice: true,
    });
    expect(
      records.some((record) => record.type === "bash_input" || record.type === "tool_call"),
    ).toBe(false);
    await until(() => states().at(-1) === "listening", "listening after the work");
  });

  test("the user's recorded words go to the session's model from the agent, never over the connection", async () => {
    const sessionId = await open();
    await startOn(sessionId);
    voice.listener?.onSignal({
      kind: "work",
      request: {
        id: "item_work_1",
        text: "Summarise this folder.",
        speech: [
          { mediaType: "audio/wav", data: new Uint8Array([1, 2, 3, 4]), durationSeconds: 1 },
        ],
      },
    });
    await until(() => sent("conversation_work").length === 1, "the work request");
    expect(JSON.stringify(client.log.notifications)).not.toContain("audio/wav");
    await promptFor(sessionId, "Summarise this folder.", sent("conversation_work")[0]?.workId);
    await until(
      () => voice.answersTo("item_work_1").some((reply) => reply.kind === "final"),
      "the answer",
    );
    const opened = server as unknown as {
      sessions: { get(id: string): { session: { records: ProtocolObject[] } } };
    };
    const record = opened.sessions
      .get(sessionId)
      .session.records.find((entry) => entry.fromVoice === true);
    expect(record).toMatchObject({ fromVoice: true, speechAttached: true });
    expect(JSON.stringify(record)).not.toContain("audio/wav");
  });

  test("the agent never prompts on its own, and a request the voice withdraws is withdrawn from the client", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    const conversationId = started.conversationId as string;
    voice.work("item_work_1", "Count the files.");
    await until(() => sent("conversation_work").length === 1, "the work request");
    await Bun.sleep(150);
    const opened = server as unknown as {
      sessions: { get(id: string): { session: { records: ProtocolObject[] } } };
    };
    expect(
      opened.sessions
        .get(sessionId)
        .session.records.filter((record) => record.type === "user_message"),
    ).toEqual([]);

    const workId = sent("conversation_work")[0]?.workId;
    voice.listener?.onSignal({ kind: "cancelWork" });
    await until(() => sent("conversation_work_cancel").length === 1, "the withdrawal");
    expect(sent("conversation_work_cancel")).toEqual([{ conversationId, workId }]);
    expect(voice.answersTo("item_work_1")).toEqual([
      { kind: "final", text: WORK_CANCELLED, failed: true },
    ]);

    await promptFor(sessionId, "Count the files.", workId);
    await until(
      () =>
        client.log
          .received("session/update")
          .some((update) => (update.update as ProtocolObject).state === "idle"),
      "the ordinary prompt's end",
    );
    expect(voice.answersTo("item_work_1")).toHaveLength(1);
  });

  test("a permission raised by spoken work waits on the client's screen and is never answered by the agent", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    voice.work("item_work_1", "write a note");
    await until(() => sent("conversation_work").length === 1, "the work request");
    const workId = sent("conversation_work")[0]?.workId;
    await promptFor(sessionId, "write a note", workId);
    await until(() => client.asked.length === 1, "the permission request", 10_000);
    const [asked] = client.asked;
    expect(asked?.method).toBe("session/request_permission");
    await until(() => states().at(-1) === "waitingForApproval", "waiting for approval");
    expect(lastState().words).toBe("Waiting for your approval on screen");

    voice.say("user", "turn_user_1", "Yes, allow it.", true);
    await Bun.sleep(200);
    expect(client.asked).toHaveLength(1);
    expect(states().at(-1)).toBe("waitingForApproval");
    // An approval answered before the notice's delay is never told to the voice.
    expect(voice.answersTo("item_work_1").filter((reply) => reply.kind === "progress")).toEqual([]);

    asked?.answer({ outcome: { outcome: "selected", optionId: "allow_once" } });
    await until(
      () => voice.answersTo("item_work_1").some((reply) => reply.kind === "final"),
      "the answer",
    );
    expect(voice.answersTo("item_work_1").at(-1)).toEqual({
      kind: "final",
      text: "Done: write a note",
    });
    await until(() => states().at(-1) === "listening", "listening after the work");
  });

  test("a turn-taking setting changed mid-conversation is said to apply next time", async () => {
    const sessionId = await open();
    await startOn(sessionId);
    await call("_otherside/settings_update", { id: "voiceDuplex", value: "half" });
    await until(() => lastState().notice !== null, "the notice");
    expect(lastState().notice).toBe(NEXT_CALL_SETTINGS_NOTICE);
    expect((component as FakeAudioComponent).io.request.echoCancellation).toBe(true);
  });

  test("a device changed mid-conversation moves the call at once, without a notice", async () => {
    const sessionId = await open();
    await startOn(sessionId);
    const audio = component as FakeAudioComponent;
    const path = join(configRoot(), "settings.json");
    writeFileSync(
      path,
      JSON.stringify({ ...loadConfigSync(), voiceOutputDevice: "output-headset" }),
    );
    await until(() => audio.io.request.output === "output-headset", "the move");
    expect(audio.opened.filter((io) => !io.stopped)).toHaveLength(1);
    await Bun.sleep(40);
    expect(lastState().notice).toBeNull();
    expect(states().at(-1)).not.toBe("ended");
  });

  test("a Codex call rejects speed changes and another provider's voice without a notice", async () => {
    const sessionId = await open();
    await startOn(sessionId);
    for (const setting of [
      { id: "antigravityVoice", value: "Arlo" },
      { id: "voiceSpeed", value: "1.5" },
    ]) {
      const unavailable = await refusal("_otherside/settings_update", setting);
      expect(unavailable.data).toEqual({ setting: setting.id });
    }
    await Bun.sleep(40);
    expect(lastState().notice).toBeNull();
    expect(voice.call.speeds).toEqual([]);
  });

  test("the provider ending the call or refusing it ends the conversation with its cause", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    voice.listener?.onClosed("The Codex voice call closed.");
    await until(() => sent("conversation_ended").length === 1, "the ending");
    expect(sent("conversation_ended")[0]).toEqual({
      conversationId: started.conversationId,
      sessionId,
      cause: "lost",
      message: "The Codex voice call closed.",
    });
    expect((component as FakeAudioComponent).io.stopped).toBe(true);

    voice = new ScriptedVoice();
    voice.refusal = "Codex refused voice for this sign-in. The call was answered with HTTP 403.";
    const refusedStart = await call("_otherside/conversation_start", { sessionId });
    expect(refusedStart.state).toMatchObject({ state: "connecting" });
    await until(() => sent("conversation_ended").length === 2, "the refusal");
    expect(sent("conversation_ended")[1]).toMatchObject({
      conversationId: refusedStart.conversationId,
      cause: "refused",
      message: "Codex refused voice for this sign-in. The call was answered with HTTP 403.",
    });
  });

  test("stop releases both devices before it answers; stopping again is fine, an unknown one is not", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    const conversationId = started.conversationId as string;
    const io = (component as FakeAudioComponent).io;
    let releasedFirst = false;
    const notify = client.notify;
    client.notify = async (method, params) => {
      if (method === "_otherside/conversation_ended") releasedFirst = io.stopped && !io.inputOpen;
      return notify(method, params);
    };
    await call("_otherside/conversation_stop", { conversationId });
    expect(io.stopped).toBe(true);
    expect(releasedFirst).toBe(true);
    expect(await call("_otherside/conversation_stop", { conversationId })).toEqual({});
    const unknown = await refusal("_otherside/conversation_stop", {
      conversationId: crypto.randomUUID(),
    });
    expect([unknown.message, unknown.data]).toEqual([
      "That spoken conversation has ended.",
      { reason: "ended" },
    ]);
    const late = await refusal("_otherside/conversation_update", { conversationId, silence: true });
    expect(late.data).toEqual({ reason: "ended" });
  });

  test("closing its session ends it as sessionClosed, devices released", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    await call("session/close", { sessionId });
    expect((component as FakeAudioComponent).io.stopped).toBe(true);
    expect(sent("conversation_ended")).toEqual([
      {
        conversationId: started.conversationId,
        sessionId,
        cause: "sessionClosed",
        message: "The session closed, so the spoken conversation ended.",
      },
    ]);
    expect(heldConversation()).toBeNull();
  });

  test("a client that goes away ends it: the audio stops and both devices are released", async () => {
    const sessionId = await open();
    const started = await startOn(sessionId);
    const io = (component as FakeAudioComponent).io;
    voice.say("model", "turn_model_1", "Still talking", false);
    voice.play();
    expect(io.queuedSamples()).toBeGreaterThan(0);
    await server.close();
    expect(io.stopped).toBe(true);
    expect(io.queuedSamples()).toBe(0);
    expect(io.inputOpen).toBe(false);
    expect(heldConversation()).toBeNull();
    expect(sent("conversation_ended").at(-1)).toMatchObject({
      conversationId: started.conversationId,
      cause: "shutdown",
    });
  });
});
