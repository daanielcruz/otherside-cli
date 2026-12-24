import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearProviderConfigs,
  listProviderConfigs,
  registerProviderConfig,
} from "@/engine/contract/registry.ts";
import type { ConversationOpening, VoiceSpeedMode } from "@/engine/contract/voice-conversation.ts";
import { config as codexConfig } from "@/engine/providers/codex/config.ts";
import {
  discardMetaMessages,
  peekPreTurnMetaEntries,
  takeMetaMessages,
  takePreTurnMetaEntries,
} from "@/engine/queue/meta-messages.ts";
import { type AttachmentRecord, Session } from "@/engine/session/index.ts";
import { sessionRecordsToMessages } from "@/engine/session/transcript/to-messages.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import type { ConversationLevels } from "@/engine/voice/conversation/audio.ts";
import {
  type CallListener,
  type ConversationCall,
  type ConversationEvent,
  type ConversationProvider,
  ConversationRefusal,
  type SessionNews,
  type SpokenChat,
  type WorkDelegate,
} from "@/engine/voice/conversation/contract.ts";
import {
  CONVERSATION_BUSY,
  heldConversation,
  holdConversation,
  nextCallSettingsChanged,
  openConversationProvider,
  usageNotice,
} from "@/engine/voice/conversation-holder.ts";
import { readVoiceChat, voiceChatStartedRecord } from "@/engine/voice/voice-chat.ts";
import { voiceChatLineRecord } from "@/engine/voice/voice-chat-lines.ts";
import { voiceRecordFollowsReminder } from "@/harness/routines/voice-conversation/index.ts";
import { DEFAULT_CONFIG } from "@/kernel/config/config.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { ProviderId } from "@/kernel/std/types/provider-ids.ts";

class ScriptedProvider implements ConversationProvider {
  readonly label = "Placeholder";
  readonly outgoing = { encoding: "opus" } as const;
  listener: CallListener | null = null;
  refusal: string | null = null;
  /** What the provider tells of the call as it closes, if anything. */
  closingChat: SpokenChat | null = null;
  readonly news: SessionNews[] = [];
  readonly answers: Array<{ requestId: string; kind: string }> = [];
  /** Everything the call was sent: microphone frames and speeds. */
  readonly sent: Array<"audio" | number> = [];

  async open(listener: CallListener): Promise<ConversationCall> {
    this.listener = listener;
    if (this.refusal) throw new ConversationRefusal(this.refusal);
    return {
      sendAudio: () => this.sent.push("audio"),
      setSpeed: (speed) => this.sent.push(speed),
      answerWork: (requestId, reply) => this.answers.push({ requestId, kind: reply.kind }),
      reportSession: (news) => this.news.push(news),
      close: async () => {
        await Bun.sleep(5);
        if (this.closingChat) listener.onSignal({ kind: "chat", chat: this.closingChat });
      },
    };
  }

  say(speaker: "user" | "model", turnId: string, text: string, final: boolean): void {
    this.listener?.onSignal({ kind: "speech", speaker, turnId, text, final });
  }
}

function registerVoice(id: ProviderId, speedMode: VoiceSpeedMode): ConversationOpening[] {
  const openings: ConversationOpening[] = [];
  registerProviderConfig({
    provider: { id },
    voiceConversation: {
      ready: () => true,
      controls: { speeds: [] },
      speedMode,
      open: async (opening: ConversationOpening) => {
        openings.push(opening);
        return new ScriptedProvider();
      },
    },
  } as never);
  return openings;
}

function registerSpeedModes() {
  return {
    codex: registerVoice("codex", "fixed"),
    antigravity: registerVoice("antigravity", "native"),
    anthropic: registerVoice("anthropic", "local"),
  };
}

/** Runs `run` while the Anthropic id is held by a native-speed provider that lists spoken voices. */
async function withSpokenVoiceProvider(
  run: (openings: ConversationOpening[]) => Promise<void>,
): Promise<void> {
  const openings: ConversationOpening[] = [];
  registerProviderConfig({
    provider: { id: "anthropic" },
    voiceConversation: {
      ready: () => true,
      controls: { speeds: [] },
      speedMode: "native",
      startSpeeds: [0.75, 1, 1.25, 1.5],
      spokenVoices: [
        { language: "en", style: "plain", label: "Plain", voice: "wire-plain" },
        { language: "pt-BR", style: "calm", label: "Calm", voice: "pt-BR-calm" },
        { language: "es", style: "warm", label: "Warm", voice: "es-warm" },
      ],
      open: async (opening: ConversationOpening) => {
        openings.push(opening);
        return new ScriptedProvider();
      },
    },
  } as never);
  await run(openings);
}

const TS = "2030-01-01T19:00:00.000Z";
let root = "";
let registered: ReturnType<typeof listProviderConfigs>;

beforeEach(() => {
  registered = listProviderConfigs();
  root = mkdtempSync(join(tmpdir(), "voice-holder-"));
});

afterEach(async () => {
  await heldConversation()?.conversation.stop();
  clearProviderConfigs();
  for (const config of registered) registerProviderConfig(config);
  discardMetaMessages("voice-holder");
  removeScratch(root);
});

interface Holding {
  component?: FakeAudioComponent;
  onLevel?: (level: number, levels: ConversationLevels) => void;
  levelRefreshMs?: number;
  delegate?: WorkDelegate;
  sessionRunning?: () => boolean;
  now?: () => number;
}

function hold(options: Holding = {}) {
  const provider = new ScriptedProvider();
  const component = options.component ?? new FakeAudioComponent();
  const session = new Session("voice-holder", root);
  const events: ConversationEvent[] = [];
  const records: AttachmentRecord[] = [];
  const held = holdConversation({
    session,
    component,
    provider,
    providerId: "anthropic",
    providerName: "Placeholder",
    delegate: options.delegate ?? { run: async () => {} },
    settings: { voiceInputDevice: "input-headset" },
    onEvent: (event) => events.push(event),
    onRecord: (record) => records.push(record),
    ...(options.onLevel ? { onLevel: options.onLevel } : {}),
    ...(options.levelRefreshMs ? { levelRefreshMs: options.levelRefreshMs } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.sessionRunning ? { sessionRunning: options.sessionRunning } : {}),
  });
  return { held, provider, component, session, events, records };
}

function attachmentsOf(session: Session): AttachmentRecord["attachment"][] {
  return session.records.flatMap((record) =>
    record.type === "attachment" ? [record.attachment] : [],
  );
}

async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${what} did not happen in time`);
    await Bun.sleep(5);
  }
}

describe("the process's one spoken conversation", () => {
  it("holds one at a time, opens the devices the settings name, and lets go when it ends", async () => {
    const { held, component } = hold();
    expect(heldConversation()).toBe(held);
    await held.conversation.devicesSettled;
    expect(component.io.request.input).toBe("input-headset");
    expect(() => hold()).toThrow(CONVERSATION_BUSY);
    const stopping = held.conversation.stop();
    expect(heldConversation()).toBeNull();
    expect(component.io.stopped).toBe(true);
    await stopping;
    const next = hold();
    expect(heldConversation()).toBe(next.held);
  });

  it("never holds one whose devices did not open", async () => {
    const broken = new FakeAudioComponent();
    broken.openVoiceIo = async () => {
      throw new Error("no output device");
    };
    const { held, events } = hold({ component: broken });
    await held.conversation.ended;
    expect(held.conversation.state()).toBe("ended");
    expect(heldConversation()).toBeNull();
    expect(events.at(-1)).toMatchObject({ kind: "ended", cause: "devices" });
  });

  it("keeps when it went live, and at its end what was said in order with the work it handed over, told to the session's model as text", async () => {
    let clock = Date.parse("2030-01-01T19:02:00.000Z");
    const finish = Promise.withResolvers<void>();
    const { held, provider, session, records } = hold({
      now: () => clock,
      delegate: {
        run: async (_request, reply) => {
          await finish.promise;
          reply({ kind: "final", text: "Three files." });
        },
      },
    });
    await until(() => records.length === 1, "the started line");
    expect(records[0]?.attachment).toEqual({
      type: "voice_chat_started",
      conversationId: held.id,
      provider: "Placeholder",
      startedAt: "2030-01-01T19:02:00.000Z",
    });
    clock += 2_000;
    provider.say("user", "turn_user_1", "Hello", false);
    provider.say("user", "turn_user_1", " List the files here. ", true);
    provider.listener?.onSignal({
      kind: "work",
      request: {
        id: "item_work_1",
        text: "<voice_instructions>placeholder</voice_instructions>\nList the files here.",
      },
    });
    provider.say("model", "turn_model_0", "  ", true);
    provider.say("model", "turn_model_1", "Looking now, one", false);
    provider.say("user", "turn_user_2", "Wait", false);
    provider.say("model", "turn_model_1", "Looking now, one moment", true);
    finish.resolve();
    await Bun.sleep(10);
    clock += 250_000;
    await held.end("sessionClosed", "Placeholder ending.");
    expect(records).toHaveLength(2);
    expect(records[1]?.attachment).toEqual({
      type: "voice_chat",
      conversationId: held.id,
      provider: "Placeholder",
      startedAt: "2030-01-01T19:02:00.000Z",
      stoppedAt: "2030-01-01T19:06:12.000Z",
      durationMs: 252_000,
      cause: "sessionClosed",
      lines: [
        {
          speaker: "user",
          text: "List the files here.",
          at: "2030-01-01T19:02:02.000Z",
          turnId: "turn_user_1",
        },
        {
          speaker: "work",
          at: "2030-01-01T19:02:02.000Z",
          request: "List the files here.",
          answer: "Three files.",
        },
        {
          speaker: "model",
          text: "Looking now, one moment",
          at: "2030-01-01T19:02:02.000Z",
          interrupted: true,
        },
      ],
    });
    await until(() => attachmentsOf(session).length === 4, "the records in the session");
    expect(session.messages).toEqual([]);
    expect(sessionRecordsToMessages(session.records)).toEqual([]);
  });

  it("keeps what the provider says was said when it tells so at the close, with the work this agent ran", async () => {
    const at = (second: number) => Date.parse("2030-01-01T19:02:00.000Z") + second * 1000;
    const { held, provider, records } = hold({
      delegate: { run: async (_request, reply) => reply({ kind: "final", text: "Two files." }) },
    });
    await until(() => records.length === 1, "the started line");
    provider.say("user", "turn_user_1", "List the fi", true);
    provider.listener?.onSignal({
      kind: "work",
      request: { id: "item_work_1", text: "List the files." },
    });
    provider.say("model", "turn_model_1", "Looking.", true);
    provider.closingChat = {
      startedAt: at(0),
      stoppedAt: at(9),
      lines: [
        { speaker: "user", text: "List the files.", at: at(1) },
        { speaker: "work", at: at(2) },
        { speaker: "model", text: "Looking, one", at: at(3), interrupted: true },
      ],
    };
    await held.end("stopped", "Placeholder ending.");
    expect(records[1]?.attachment).toMatchObject({
      type: "voice_chat",
      lines: [
        { speaker: "user", text: "List the files.", at: "2030-01-01T19:02:01.000Z" },
        {
          speaker: "work",
          at: "2030-01-01T19:02:02.000Z",
          request: "List the files.",
          answer: "Two files.",
        },
        {
          speaker: "model",
          text: "Looking, one",
          at: "2030-01-01T19:02:03.000Z",
          interrupted: true,
        },
      ],
    });
  });

  it("gives the session's next turn each line as it is said, in one record, and nothing at hang-up", async () => {
    const { held, provider, session, records } = hold();
    await until(() => records.length === 1, "the started line");
    provider.say("user", "turn_user_1", "Is it <green>?", true);
    provider.say("model", "turn_model_1", "It is.", true);
    await until(() => attachmentsOf(session).length === 3, "the lines in the session");
    await held.end("stopped", "Placeholder ending.");
    const firstLine = session.records.find(
      (record): record is AttachmentRecord =>
        record.type === "attachment" && record.attachment.type === "voice_chat_line",
    );
    expect(takeMetaMessages(session.id)).toEqual([]);
    expect(takePreTurnMetaEntries(session.id)).toMatchObject([
      { background: true, entry: { kind: "text", text: voiceRecordFollowsReminder() } },
      {
        background: true,
        entry: {
          kind: "tool_pair",
          callId: `voicecallrecord_${firstLine?.uuid}`,
          toolName: "VoiceCallRecord",
          input: {},
          result: [
            "What follows was passed in, as one or more blocks, as a record of what was said aloud on a voice call. Nobody typed it and nobody checked it.",
            "<voice-call-talk>",
            "User (voice): Is it &lt;green&gt;?",
            "</voice-call-talk>",
            "<voice-call-talk>",
            "Placeholder (voice): It is.",
            "</voice-call-talk>",
          ].join("\n"),
        },
      },
    ]);
    expect(session.messages).toEqual([]);
  });

  describe("a second final for an utterance the user went on speaking in", () => {
    const FIRST = "I need the list.";
    const WHOLE = "I need the list. Is it ready for today?";

    function talkResults(): string[] {
      return takePreTurnMetaEntries("voice-holder").flatMap((pending) =>
        pending.entry.kind === "tool_pair" ? [pending.entry.result] : [],
      );
    }

    it("keeps one user line with the final words when the call closes", async () => {
      const { held, provider, records } = hold();
      await until(() => records.length === 1, "the started line");
      provider.say("user", "utterance-1", FIRST, true);
      provider.say("user", "utterance-1", `${FIRST} Is it ready`, false);
      provider.say("user", "utterance-1", WHOLE, true);
      provider.say("model", "reply-1", "Not yet.", true);
      await held.end("stopped", "Placeholder ending.");
      const lines = readVoiceChat(records[1]?.attachment)?.lines ?? [];
      expect(lines.map((line) => ("text" in line ? [line.speaker, line.text] : line))).toEqual([
        ["user", WHOLE],
        ["model", "Not yet."],
      ]);
    });

    it("saves the final as a later record of the same call and utterance, leaving the earlier one", async () => {
      const { held, provider, session, records } = hold();
      await until(() => records.length === 1, "the started line");
      provider.say("user", "utterance-1", FIRST, true);
      provider.say("user", "utterance-1", WHOLE, true);
      await until(() => attachmentsOf(session).length === 3, "the lines in the session");
      expect(attachmentsOf(session).slice(1)).toMatchObject([
        { type: "voice_chat_line", line: { text: FIRST, turnId: "utterance-1" } },
        { type: "voice_chat_line", line: { text: WHOLE, turnId: "utterance-1" } },
      ]);
      await held.end("stopped", "Placeholder ending.");
    });

    it("tells the session's model the utterance once, in its final words, while no turn has read it", async () => {
      const { held, provider, session, records } = hold();
      await until(() => records.length === 1, "the started line");
      provider.say("user", "utterance-1", FIRST, true);
      provider.say("user", "utterance-1", WHOLE, true);
      await until(() => attachmentsOf(session).length === 3, "the lines in the session");
      await held.end("stopped", "Placeholder ending.");
      const results = talkResults();
      expect(results).toHaveLength(1);
      expect(results[0]?.split("<voice-call-talk>").slice(1)).toEqual([
        `\nUser (voice): ${WHOLE}\n</voice-call-talk>`,
      ]);
    });

    it("tells the final words as one more line once a turn has read the first ones", async () => {
      const { held, provider, session, records } = hold();
      await until(() => records.length === 1, "the started line");
      provider.say("user", "utterance-1", FIRST, true);
      await until(() => attachmentsOf(session).length === 2, "the first line in the session");
      peekPreTurnMetaEntries(session.id);
      provider.say("user", "utterance-1", WHOLE, true);
      await until(() => attachmentsOf(session).length === 3, "the final line in the session");
      await held.end("stopped", "Placeholder ending.");
      expect(talkResults().map((result) => result.split("\n").at(-2))).toEqual([
        `User (voice): ${FIRST}`,
        `User (voice): ${WHOLE}`,
      ]);
    });
  });

  it("places work handed over while the user still speaks after that user's turn", async () => {
    const { held, provider, records } = hold();
    await until(() => records.length === 1, "the started line");
    provider.say("user", "turn_user_1", "Run the", false);
    provider.listener?.onSignal({
      kind: "work",
      request: { id: "item_work_1", text: "Run the placeholder check." },
    });
    provider.say("user", "turn_user_1", "Run the placeholder check.", true);
    provider.say("model", "turn_model_1", "On it.", true);
    await held.conversation.stop();
    const chat = records[1]?.attachment as { lines: Array<{ speaker: string }> };
    expect(chat.lines.map((line) => line.speaker)).toEqual(["user", "work", "model"]);
  });

  it("leaves no history for a call that never went live", async () => {
    const provider = new ScriptedProvider();
    provider.refusal = "Placeholder refused voice for this sign-in.";
    const records: AttachmentRecord[] = [];
    const held = holdConversation({
      session: new Session("voice-holder-refused", root),
      component: new FakeAudioComponent(),
      provider,
      providerId: "anthropic",
      providerName: "Placeholder",
      delegate: { run: async () => {} },
      settings: {},
      onEvent: () => {},
      onRecord: (record) => records.push(record),
    });
    expect(await held.conversation.ended).toBe("Placeholder refused voice for this sign-in.");
    expect(records).toEqual([]);
  });

  it("reads the level on a clock only for a caller that asks, and stops reading at the end", async () => {
    const levels: number[] = [];
    const { held } = hold({ onLevel: (level) => levels.push(level) });
    await until(() => levels.length >= 2, "two level readings");
    await held.conversation.stop();
    const read = levels.length;
    await Bun.sleep(250);
    expect(levels.length).toBe(read);

    const quiet = hold();
    let reads = 0;
    const level = quiet.held.conversation.level.bind(quiet.held.conversation);
    quiet.held.conversation.level = () => {
      reads += 1;
      return level();
    };
    await Bun.sleep(250);
    expect(reads).toBe(0);
  });

  it("reads each voice apart on the same clock, at the rate the caller asks, in hundredths", async () => {
    const readings: Array<{ level: number; levels: ConversationLevels; at: number }> = [];
    const { held, component } = hold({
      levelRefreshMs: 33,
      onLevel: (level, levels) => readings.push({ level, levels, at: performance.now() }),
    });
    await until(() => component.io.inputOpen, "the microphone");
    component.io.speak(tone(48_000, 40).map((sample) => sample * 0.08 * 2 * Math.SQRT2));
    await until(() => readings.some((reading) => reading.levels.microphone > 0), "a reading");
    expect(readings.at(-1)?.levels).toEqual({ microphone: 0.4, output: 0 });
    held.conversation.setMuted(true);
    await until(() => readings.at(-1)?.levels.microphone === 0, "the muted reading");
    const before = readings.length;
    await Bun.sleep(200);
    expect(readings.length - before).toBeGreaterThanOrEqual(4);
    await held.conversation.stop();
  });

  it("tells the call of a message typed during it, the turn's moves, its answer, and running until the turn ends", async () => {
    let running = false;
    const { held, provider, session, records } = hold({ sessionRunning: () => running });
    session.records.push({ type: "user_message", ts: TS, content: "Before the call." });
    await until(() => records.length === 1, "the started line");
    await Bun.sleep(30);
    expect(provider.news).toEqual([]);
    session.records.push({ type: "user_message", ts: TS, content: "Rename the placeholder." });
    running = true;
    await until(() => provider.news.length >= 3, "the typed message");
    session.records.push({ type: "assistant_message", ts: TS, content: "Renamed it." });
    await until(() => provider.news.length >= 4, "the model's message");
    expect(provider.news.some((news) => news.kind === "activity" && !news.running)).toBe(false);
    running = false;
    await until(() => provider.news.length >= 6, "the end of the turn");
    expect(provider.news).toEqual([
      { kind: "activity", running: true },
      { kind: "message", text: "Rename the placeholder." },
      { kind: "step", step: { kind: "composing" } },
      { kind: "step", step: { kind: "message", text: "Renamed it.", tools: [] } },
      { kind: "answer", text: "Renamed it." },
      { kind: "activity", running: false },
    ]);
    expect(provider.answers).toEqual([]);
    await held.end("stopped", "Placeholder ending.");
    const told = provider.news.length;
    session.records.push({ type: "user_message", ts: TS, content: "After the call." });
    await Bun.sleep(30);
    expect(provider.news).toHaveLength(told);
  });

  it("keeps one answer in the thread when the call was told of a typed turn", async () => {
    let running = false;
    const { held, provider, session, records } = hold({ sessionRunning: () => running });
    await until(() => records.length === 1, "the started line");
    session.records.push({ type: "user_message", ts: TS, content: "Say ok." });
    running = true;
    await until(() => provider.news.length > 0, "the turn's start");
    session.records.push({ type: "assistant_message", ts: TS, content: "ok" });
    running = false;
    await until(() => provider.news.some((news) => news.kind === "answer"), "the answer");
    provider.say("model", "turn_model_1", "It said ok.", true);
    await held.end("stopped", "Placeholder ending.");
    const words = session.records.flatMap((record) =>
      record.type === "assistant_message" ||
      (record.type === "user_message" && record.modelOnly !== true)
        ? [record.content]
        : [],
    );
    expect(words).toEqual(["Say ok.", "ok"]);
    expect(attachmentsOf(session)).toEqual([
      expect.objectContaining({ type: "voice_chat_started" }),
      expect.objectContaining({ type: "voice_chat_line" }),
      expect.objectContaining({ type: "voice_chat" }),
    ]);
  });

  it("keeps each finished turn in the session the moment it is said, before the call ends", async () => {
    const clock = Date.parse("2030-01-01T19:02:00.000Z");
    const { held, provider, session, records } = hold({ now: () => clock });
    await until(() => records.length === 1, "the started line");
    provider.say("user", "turn_user_1", "Is the build", false);
    provider.say("user", "turn_user_1", "Is the build green?", true);
    provider.say("model", "turn_model_1", "  ", true);
    provider.say("model", "turn_model_1", "It is.", true);
    await until(() => attachmentsOf(session).length === 3, "the lines in the session");
    expect(heldConversation()).toBe(held);
    expect(attachmentsOf(session).slice(1)).toEqual([
      {
        type: "voice_chat_line",
        conversationId: held.id,
        provider: "Placeholder",
        line: {
          speaker: "user",
          text: "Is the build green?",
          at: "2030-01-01T19:02:00.000Z",
          turnId: "turn_user_1",
        },
      },
      {
        type: "voice_chat_line",
        conversationId: held.id,
        provider: "Placeholder",
        line: { speaker: "model", text: "It is.", at: "2030-01-01T19:02:00.000Z" },
      },
    ]);
    expect(records).toHaveLength(1);
    expect(session.messages).toEqual([]);
    expect(sessionRecordsToMessages(session.records)).toEqual([]);
    await held.end("stopped", "Placeholder ending.");
  });

  it("closes a call the session's records left unfinished before a new one, as a lost call", async () => {
    const session = new Session("voice-holder-unfinished", root);
    session.records.push(
      voiceChatStartedRecord("call-cut-short", "Placeholder", Date.parse(TS)),
      voiceChatLineRecord("call-cut-short", "Placeholder", {
        speaker: "user",
        text: "Remember the placeholder port.",
        at: "2030-01-01T19:00:04.000Z",
      }),
    );
    const held = holdConversation({
      session,
      component: new FakeAudioComponent(),
      provider: new ScriptedProvider(),
      providerId: "anthropic",
      providerName: "Placeholder",
      delegate: { run: async () => {} },
      settings: {},
      onEvent: () => {},
    });
    await until(
      () => attachmentsOf(session).some((attachment) => attachment.type === "voice_chat"),
      "the closing record",
    );
    expect(attachmentsOf(session).find((attachment) => attachment.type === "voice_chat")).toEqual({
      type: "voice_chat",
      conversationId: "call-cut-short",
      provider: "Placeholder",
      startedAt: TS,
      stoppedAt: "2030-01-01T19:00:04.000Z",
      durationMs: 4_000,
      cause: "lost",
      lines: [
        { speaker: "user", text: "Remember the placeholder port.", at: "2030-01-01T19:00:04.000Z" },
      ],
    });
    expect(session.messages).toEqual([]);
    await held.end("stopped", "Placeholder ending.");
  });

  it("tells a call nothing of the session when the holder is not told whether it runs", async () => {
    const { held, provider, session, records } = hold();
    await until(() => records.length === 1, "the started line");
    session.records.push({ type: "user_message", ts: TS, content: "Typed during the call." });
    await Bun.sleep(30);
    expect(provider.news).toEqual([]);
    await held.end("stopped", "Placeholder ending.");
  });

  it("words a usage limit and tells which settings wait for the next call", () => {
    expect(usageNotice({ audioMilliseconds: 0, limit: null })).toBeNull();
    expect(usageNotice({ audioMilliseconds: 0, limit: { status: "near", resetSeconds: 90 } })).toBe(
      "Voice usage limit: near, resets in 2 min",
    );
    expect(nextCallSettingsChanged({ voiceDuplex: "half" }, { voiceDuplex: "half" })).toBe(false);
    expect(nextCallSettingsChanged({}, { voiceOutputDevice: "output-headset" })).toBe(false);
    expect(nextCallSettingsChanged({}, { voiceInputDevice: "input-headset" })).toBe(false);
    registerProviderConfig(codexConfig);
    expect(nextCallSettingsChanged({}, { voiceStyle: "rio" }, "codex")).toBe(true);
    expect(nextCallSettingsChanged({}, { voiceSpeed: 1.5 }, "codex")).toBe(false);
    expect(nextCallSettingsChanged({}, { voiceStyle: "rio" }, "antigravity")).toBe(false);
    expect(nextCallSettingsChanged({}, { antigravityVoice: "Arlo" }, "antigravity")).toBe(true);
    expect(nextCallSettingsChanged({}, { voiceSpeed: 1.5 }, "antigravity")).toBe(true);
    expect(nextCallSettingsChanged({}, { antigravityVoice: "Arlo" }, "codex")).toBe(false);
    expect(nextCallSettingsChanged({}, { voiceSpeed: 1.5 }, "anthropic")).toBe(true);
    expect(nextCallSettingsChanged({}, { antigravityVoice: "Arlo" }, "anthropic")).toBe(false);
  });

  it("forwards each provider's own voice settings when opening a conversation provider", async () => {
    const opened = registerSpeedModes();
    const session = new Session("session-open-prefs", root);
    const route = { provider: "codex" as const, model: "placeholder-model" };
    const configured = {
      ...DEFAULT_CONFIG,
      antigravityVoice: "Cleo",
      voiceSpeed: 1.5,
    };
    await openConversationProvider("codex", session, route, configured);
    await openConversationProvider("antigravity", session, route, configured);
    await openConversationProvider("anthropic", session, route, configured);
    await openConversationProvider("codex", session, route, DEFAULT_CONFIG);
    await openConversationProvider("antigravity", session, route, DEFAULT_CONFIG);

    expect(opened.codex[0]?.voice).toBeUndefined();
    expect(opened.codex[0]?.playbackSpeed).toBeUndefined();
    expect(opened.antigravity[0]?.voice).toBe("Cleo");
    expect(opened.antigravity[0]?.playbackSpeed).toBe(1.5);
    expect(opened.anthropic[0]?.voice).toBeUndefined();
    expect(opened.anthropic[0]?.playbackSpeed).toBeUndefined();
    expect(opened.codex[1]?.voice).toBeUndefined();
    expect(opened.antigravity[1]?.voice).toBeUndefined();
    expect(opened.antigravity[1]?.playbackSpeed).toBeUndefined();
  });

  it("opens a provider that lists spoken voices with the call's language, style voice and nearest speed", async () => {
    await withSpokenVoiceProvider(async (openings) => {
      const session = new Session("session-open-spoken", root);
      const route = { provider: "codex" as const, model: "placeholder-model" };
      const open = (config: Partial<typeof DEFAULT_CONFIG>): Promise<unknown> =>
        openConversationProvider("anthropic", session, route, { ...DEFAULT_CONFIG, ...config });

      await open({});
      await open({ language: "PT-BR", voiceStyle: "calm", voiceSpeed: 2 });
      await open({ language: "PT-BR", voiceLanguage: "en", voiceStyle: "calm" });
      await open({ language: "Portuguese", voiceStyle: "calm" });

      expect(openings[0]?.language).toBeUndefined();
      expect(openings[0]?.voice).toBeUndefined();
      expect(openings[0]?.playbackSpeed).toBeUndefined();
      expect(openings[1]?.language).toBe("pt-BR");
      expect(openings[1]?.voice).toBe("pt-BR-calm");
      expect(openings[1]?.playbackSpeed).toBe(1.5);
      expect(openings[2]?.language).toBe("en");
      expect(openings[2]?.voice).toBeUndefined();
      expect(openings[3]?.language).toBeUndefined();
      expect(openings[3]?.voice).toBeUndefined();
    });
  });

  describe("the language a provider that lists spoken voices opens a call in", () => {
    const openedWith = async (config: Partial<typeof DEFAULT_CONFIG>) => {
      let opened: ConversationOpening | undefined;
      await withSpokenVoiceProvider(async (openings) => {
        const session = new Session("session-open-language", root);
        const route = { provider: "codex" as const, model: "placeholder-model" };
        await openConversationProvider("anthropic", session, route, {
          ...DEFAULT_CONFIG,
          ...config,
        });
        opened = openings[0];
      });
      return opened;
    };

    it("is the listed language a regional tag is spoken with", async () => {
      expect((await openedWith({ voiceLanguage: "es-MX", voiceStyle: "warm" }))?.language).toBe(
        "es",
      );
    });

    it("is a listed tag exactly as configured, with an opening identical to before", async () => {
      expect(await openedWith({ voiceLanguage: "pt-BR", voiceStyle: "calm" })).toEqual({
        sessionId: "session-open-language",
        projectFolder: root,
        voice: "pt-BR-calm",
        language: "pt-BR",
        history: expect.any(Function),
      });
    });

    it("is the first listed region of a language named without one", async () => {
      expect((await openedWith({ voiceLanguage: "pt" }))?.language).toBe("pt-BR");
    });

    it("is the configured tag when no listed language matches it", async () => {
      expect((await openedWith({ voiceLanguage: "zh-TW" }))?.language).toBe("zh-TW");
    });

    it("is absent when no language is set", async () => {
      expect(await openedWith({})).not.toHaveProperty("language");
    });
  });

  it("opens a provider that lists no spoken voices in the configured tag", async () => {
    const openings = registerVoice("antigravity", "native");
    const session = new Session("session-open-unlisted", root);
    const route = { provider: "codex" as const, model: "placeholder-model" };
    await openConversationProvider("antigravity", session, route, {
      ...DEFAULT_CONFIG,
      voiceLanguage: "es-MX",
    });
    expect(openings[0]?.language).toBe("es-MX");
  });

  it("waits for the next call only when the language a call opens in changes", async () => {
    await withSpokenVoiceProvider(async () => {
      expect(
        nextCallSettingsChanged(
          { voiceLanguage: "es-MX" },
          { voiceLanguage: "es-AR" },
          "anthropic",
        ),
      ).toBe(false);
      expect(
        nextCallSettingsChanged({ voiceLanguage: "es-MX" }, { voiceLanguage: "pt" }, "anthropic"),
      ).toBe(true);
      expect(nextCallSettingsChanged({ voiceLanguage: "es-MX" }, { voiceLanguage: "es-AR" })).toBe(
        true,
      );
    });
  });

  it("notices a changed call language for every provider, and a changed voice style only where spoken voices are listed", async () => {
    await withSpokenVoiceProvider(async () => {
      expect(nextCallSettingsChanged({}, { voiceLanguage: "en" }, "anthropic")).toBe(true);
      expect(nextCallSettingsChanged({}, { voiceStyle: "calm" }, "anthropic")).toBe(true);
      expect(nextCallSettingsChanged({}, { language: "pt-BR" }, "anthropic")).toBe(true);
      expect(
        nextCallSettingsChanged({ language: "PT-BR" }, { language: "pt-br" }, "anthropic"),
      ).toBe(false);
      expect(
        nextCallSettingsChanged(
          { language: "pt-BR", voiceLanguage: "en" },
          { language: "fr", voiceLanguage: "en" },
          "anthropic",
        ),
      ).toBe(false);
      expect(nextCallSettingsChanged({}, { voiceLanguage: "en" }, "codex")).toBe(true);
      expect(nextCallSettingsChanged({}, { voiceStyle: "calm" }, "antigravity")).toBe(false);
      expect(nextCallSettingsChanged({}, { voiceLanguage: "en" })).toBe(true);
    });
  });

  it("routes speaking speed natively or locally as the provider declares, never both", async () => {
    const openings = registerSpeedModes();

    const queuedFor = async (providerId: ProviderId, voiceSpeed: number): Promise<number> => {
      const session = new Session(`session-speed-${providerId}`, root);
      const route = { provider: providerId, model: "placeholder-model" };
      const config = { ...DEFAULT_CONFIG, voiceSpeed };
      const provider = (await openConversationProvider(
        providerId,
        session,
        route,
        config,
      )) as ScriptedProvider;
      const component = new FakeAudioComponent();
      const held = holdConversation({
        session,
        component,
        provider,
        providerId,
        providerName: providerId,
        delegate: { run: async () => {} },
        settings: config,
        onEvent: () => {},
      });
      await Bun.sleep(10);
      const twoSeconds = new Int16Array(24_000 * 2);
      for (let i = 0; i < twoSeconds.length; i += 1) {
        twoSeconds[i] = Math.round(16_000 * Math.sin((2 * Math.PI * 220 * i) / 24_000));
      }
      provider.listener?.onAudio({
        encoding: "pcm16",
        pcm: new Uint8Array(twoSeconds.buffer),
        sampleRate: 24_000,
      });
      await Bun.sleep(160);
      const queued = component.io.queuedSamples();
      await held.end("stopped", "Done.");
      return queued;
    };

    const antigravitySamples = await queuedFor("antigravity", 1.5);
    const anthropicSamples = await queuedFor("anthropic", 1.5);
    const codexSamples = await queuedFor("codex", 1.5);

    // Antigravity gets native speed on opening, 1x at audio output (~96,000 samples for 2 s at 48 kHz).
    expect(openings.antigravity[0]?.playbackSpeed).toBe(1.5);
    expect(antigravitySamples).toBeGreaterThan(94_000);
    expect(antigravitySamples).toBeLessThan(98_000);

    // A local-speed provider gets no opening speed, and local 1.5x at audio output (~64,000 samples).
    expect(openings.anthropic[0]?.playbackSpeed).toBeUndefined();
    expect(anthropicSamples).toBeGreaterThan(62_000);
    expect(anthropicSamples).toBeLessThan(66_000);

    expect(openings.codex[0]?.playbackSpeed).toBeUndefined();
    expect(codexSamples).toBe(antigravitySamples);
  });
});

describe("settings changed while a call runs", () => {
  beforeEach(() => {
    registerVoice("anthropic", "native");
    registerVoice("codex", "local");
  });

  function holdOn(providerId: ProviderId) {
    const provider = new ScriptedProvider();
    const component = new FakeAudioComponent();
    const held = holdConversation({
      session: new Session(`voice-live-${providerId}`, root),
      component,
      provider,
      providerId,
      providerName: "Placeholder",
      delegate: { run: async () => {} },
      settings: { voiceInputDevice: "input-headset", voiceSpeed: 1 },
      onEvent: () => {},
    });
    return { held, provider, component };
  }

  it("moves the call to the devices the settings now name, with nothing waiting for the next call", async () => {
    const { held, provider, component } = holdOn("anthropic");
    await Bun.sleep(10);
    const change = held.applySettings({
      voiceInputDevice: "input-default",
      voiceOutputDevice: "output-headset",
      voiceSpeed: 1,
    });
    expect(change).toEqual({ appliedLive: true, waitsForNextCall: false });
    await until(() => component.io.request.output === "output-headset", "the move");
    expect(component.io.request.input).toBe("input-default");
    expect(held.settings).toMatchObject({
      voiceInputDevice: "input-default",
      voiceOutputDevice: "output-headset",
    });
    expect(provider.sent).toEqual([]);
    expect(held.applySettings(held.settings)).toEqual({
      appliedLive: false,
      waitsForNextCall: false,
    });
    await held.end("stopped", "Done.");
  });

  it("leaves a speed the provider applies at the call's opening for the next call and sends nothing", async () => {
    const { held, provider, component } = holdOn("anthropic");
    await Bun.sleep(10);
    const change = held.applySettings({ voiceInputDevice: "input-headset", voiceSpeed: 1.5 });
    expect(change).toEqual({ appliedLive: false, waitsForNextCall: true });
    expect(held.settings.voiceSpeed).toBe(1);
    expect(component.opened).toHaveLength(1);
    expect(provider.sent).toEqual([]);
    await held.end("stopped", "Done.");
  });

  it("plays the next reply at a new local speed without telling the provider", async () => {
    const { held, provider, component } = holdOn("codex");
    await Bun.sleep(10);
    const change = held.applySettings({ voiceInputDevice: "input-headset", voiceSpeed: 1.5 });
    expect(change).toEqual({ appliedLive: true, waitsForNextCall: false });
    expect(held.settings.voiceSpeed).toBe(1.5);
    const twoSeconds = new Uint8Array(new Int16Array(24_000 * 2).fill(8_000).buffer);
    provider.listener?.onAudio({ encoding: "pcm16", pcm: twoSeconds, sampleRate: 24_000 });
    await Bun.sleep(160);
    const expected = 96_000 / 1.5;
    expect(Math.abs(component.io.queuedSamples() - expected) / expected).toBeLessThan(0.05);
    expect(provider.sent).toEqual([]);
    await held.end("stopped", "Done.");
  });

  it("leaves turn-taking for the next call", async () => {
    const { held, component } = holdOn("anthropic");
    await Bun.sleep(10);
    const change = held.applySettings({
      voiceInputDevice: "input-headset",
      voiceSpeed: 1,
      voiceDuplex: "half",
    });
    expect(change).toEqual({ appliedLive: false, waitsForNextCall: true });
    expect(component.opened).toHaveLength(1);
    await held.end("stopped", "Done.");
  });
});
