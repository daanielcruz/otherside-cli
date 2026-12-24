import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import {
  FakeAudioComponent,
  tone,
} from "@/engine/voice/conversation/__tests__/audio-component-fixture.ts";
import type {
  ConversationEvent,
  SpeechClip,
  WorkDelegate,
  WorkReply,
} from "@/engine/voice/conversation/contract.ts";
import { type Conversation, startConversation } from "@/engine/voice/conversation/conversation.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import { saveFor } from "@/kernel/storage/credentials.ts";
import { GRPC_LIBRARY_AGENT, userAgent } from "../../fingerprint.ts";
import { turnIds } from "../../turn.ts";
import { doubleField, messageField, stringField, varintField } from "../protobuf.ts";
import {
  geminiConversationProvider,
  TRANSCRIPTION_SWITCH,
  VOICE_NOT_OFFERED,
} from "../provider.ts";
import type { VoiceFacts } from "../service.ts";
import {
  cleanUserSpeech,
  REPLY_CUT_MARK,
  SPEECH_LIMIT_BYTES,
  speechOf,
  VOICE_HUNG_UP,
} from "../session.ts";
import {
  transcriptionAudioMessage,
  transcriptionSetupMessage,
  transcriptionTurnEndMessage,
} from "../transcription-wire.ts";
import {
  readWorkMessage,
  type StateUpdate,
  stateUpdateResponse,
  type WorkMessage,
} from "../tunnel-wire.ts";
import {
  readServerMessage,
  settingsMessage,
  setupMessage,
  tunnelReplyMessage,
  userTranscriptMessage,
} from "../wire.ts";
import {
  type CapturedStream,
  encodeCapturedMessage,
  messagesOf,
  streamsOf,
} from "./captured-wire.ts";
import {
  type FakeStream,
  FakeVoiceService,
  replayVoiceStream,
  voiceMessage,
  waitUntil,
} from "./fake-voice-service.ts";

const SESSION_ID = "session-placeholder-voice";
const ACCESS_TOKEN = "access-placeholder";
const IDS = turnIds(SESSION_ID);
const FACTS: VoiceFacts = {
  enabled: true,
  catalog: {
    models: [
      {
        label: "Placeholder Model (Medium)",
        modelNumber: 1437,
        supportsImages: true,
        quota: { remainingFraction: 0.5, resetSeconds: 1_800_000_000 },
        tagTitle: "New",
        tagDescription: "",
        mimeTypes: ["audio/wav"],
        modelId: "gemini-4-carbon-medium",
      },
    ],
    sorts: [{ name: "Recommended", groups: [["Placeholder Model (Medium)"]] }],
    defaultModelNumber: 1437,
  },
  transcriptionModel: "models/placeholder-transcriber",
};

const [appSmallTalk, appInterrupted] = streamsOf("app", "StreamVoice");
const [, terminalTask] = streamsOf("terminal", "StreamVoice");
const [appRecogniser] = streamsOf("app", "BidiGenerateContent");
if (!appSmallTalk || !appInterrupted || !terminalTask || !appRecogniser) {
  throw new Error("the captured streams are missing");
}

let fake: FakeVoiceService;
let directory: string;
let previousConfig: string | undefined;
let previousSwitch: string | undefined;

beforeAll(async () => {
  await saveFor("antigravity", {
    accessToken: ACCESS_TOKEN,
    refreshToken: "refresh-placeholder",
    expiresAt: Date.now() + 3_600_000,
    projectId: "project-placeholder",
  });
});

beforeEach(async () => {
  previousConfig = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  previousSwitch = process.env[TRANSCRIPTION_SWITCH];
  directory = mkdtempSync(join(tmpdir(), "gemini-voice-"));
  // A late transcription connection must never enter the next test's stream list.
  fake = new FakeVoiceService();
  await fake.listen();
  process.env.OTHERSIDE_DEVTOOLS_CONFIG = fake.devtoolsConfig(directory);
  delete process.env[TRANSCRIPTION_SWITCH];
  resetDevtoolsForTest();
});

afterEach(async () => {
  await fake.stop();
  if (previousConfig === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  else process.env.OTHERSIDE_DEVTOOLS_CONFIG = previousConfig;
  if (previousSwitch === undefined) delete process.env[TRANSCRIPTION_SWITCH];
  else process.env[TRANSCRIPTION_SWITCH] = previousSwitch;
  resetDevtoolsForTest();
  removeScratch(directory);
});

interface Running {
  conversation: Conversation;
  component: FakeAudioComponent;
  events: ConversationEvent[];
}

const idle: WorkDelegate = { run: async () => {} };

function start(
  delegate: WorkDelegate = idle,
  facts: VoiceFacts = FACTS,
  overrides: { voice?: string; playbackSpeed?: number; language?: string } = {},
): Running {
  const component = new FakeAudioComponent();
  const events: ConversationEvent[] = [];
  const conversation = startConversation({
    component,
    provider: geminiConversationProvider({
      sessionId: SESSION_ID,
      projectFolder: "/placeholder/project",
      model: "gemini-4-carbon",
      effort: "medium",
      ...overrides,
      history: () => [
        { speaker: "user", text: "Reply with one word." },
        { speaker: "model", text: "Ready." },
      ],
      readFacts: async () => facts,
    }),
    delegate,
    onEvent: (event) => events.push(event),
  });
  return { conversation, component, events };
}

function words(events: ConversationEvent[]): string[] {
  return events.flatMap((event) =>
    event.kind === "transcript" && event.final ? [`${event.speaker}: ${event.text}`] : [],
  );
}

/** Each forming caption of `speaker`, by its turn, in order. */
function captions(events: ConversationEvent[], speaker: "user" | "model"): string[] {
  return events.flatMap((event) =>
    event.kind === "transcript" && !event.final && event.speaker === speaker
      ? [`${event.turnId}: ${event.text}`]
      : [],
  );
}

function states(events: ConversationEvent[]): string[] {
  return events.flatMap((event) => (event.kind === "state" ? [event.state] : []));
}

function stateReply(update: Omit<StateUpdate, "trajectoryId">): Buffer {
  return tunnelReplyMessage({
    callId: 1,
    response: stateUpdateResponse({ trajectoryId: IDS.trajectoryId, ...update }),
  });
}

/** The work requests a captured stream hands over, as the client reads them. */
function handedOver(stream: CapturedStream): WorkMessage[] {
  return messagesOf(stream, "s2c").flatMap((event) => {
    const read = readServerMessage(encodeCapturedMessage(event));
    return read.kind === "call" && read.call.start?.method === "SEND_USER_CASCADE_MESSAGE"
      ? [readWorkMessage(read.call.start.request)]
      : [];
  });
}

/** A call the service makes with no request, by its method number. */
function bareCall(callId: number, method: number): Buffer {
  return messageField(1, [
    messageField(3, [varintField(1, callId), messageField(2, [varintField(1, method)])]),
  ]);
}

function failedStatus(reason: number, message: string): Buffer {
  return messageField(1, [
    messageField(2, [varintField(1, 5), varintField(2, reason), stringField(3, message)]),
  ]);
}

const HANDLE_CASCADE_USER_INTERACTION = 4;
const UNKNOWN_METHOD = 99;
const ACCESS_DENIED = 5;

describe("Antigravity voice conversation against the replayed service", () => {
  it("holds small talk to the voice's own goodbye, with this client's identity and nothing added", async () => {
    fake.onVoiceStream = (stream) => replayVoiceStream(stream, appSmallTalk);
    const { conversation, component, events } = start();
    const reason = await conversation.ended;
    const [stream] = fake.voiceStreams;
    if (!stream) throw new Error("no voice stream was opened");

    expect(fake.voiceStreams).toHaveLength(1);
    expect(stream.headers.filter(([name]) => !name.startsWith(":") || name === ":method")).toEqual([
      [":method", "POST"],
      ["content-type", "application/grpc"],
      ["user-agent", `${userAgent()} ${GRPC_LIBRARY_AGENT}`],
      ["te", "trailers"],
      ["authorization", `Bearer ${ACCESS_TOKEN}`],
    ]);
    expect(stream.received[0]).toEqual(
      setupMessage({
        conversationId: IDS.conversationId,
        voice: "Fola",
        planModel: 1437,
        playbackSpeed: 1,
        sendsUserTranscript: true,
        speakProgress: false,
      }),
    );
    expect(stream.received[1]?.length).toBe(646);

    expect(reason).toBe(VOICE_HUNG_UP);
    expect(states(events).slice(0, 2)).toEqual(["connecting", "listening"]);
    expect(states(events)).toContain("speaking");
    expect(words(events)).toEqual([
      "user: Is the sound",
      "model: Of course, here we go: one, two, three, four, five,",
      "user: What is this",
      "model: You are welcome, it was good to talk with y",
      "user: Show me",
      "model: All right, I have stopped that",
    ]);
    // The user's words show while they form, as the service shows them so far, under the
    // final turn's id; forming words alone never cut the voice.
    expect(captions(events, "user")).toEqual([
      "utterance-1: Can y",
      "utterance-1: Can yo",
      "utterance-1: Can you hear me well, and",
      "utterance-2: T",
      "utterance-2: Tell me the n",
      "utterance-3: Please s",
      "utterance-3: Please s",
    ]);

    const replies = stream.clientMessages(4);
    expect(replies[0]).toEqual(
      stateReply({
        status: "IDLE",
        steps: {
          changed: [
            {
              index: 0,
              step: { status: "DONE", userInput: { text: "Reply with one word.", tags: [] } },
            },
            {
              index: 1,
              step: { status: "DONE", modelResponse: { text: "Ready.", toolNames: [] } },
            },
          ],
          total: 2,
        },
      }),
    );
    expect(replies.at(-1)).toEqual(
      tunnelReplyMessage({ callId: 1, end: { code: 1, message: "context canceled" } }),
    );
    expect(stream.halfClosed).toBe(true);
    expect(stream.reset).toBe(false);
    expect(component.io.stopped).toBe(true);
  });

  it("sends silence from the first instant and whenever the microphone is not heard", async () => {
    fake.onVoiceStream = (stream) => {
      setTimeout(() => stream.send(voiceMessage({ status: { state: "LISTENING" } })), 150);
    };
    const { conversation } = start();
    await waitUntil(() => conversation.state() === "listening", "listening");
    const [stream] = fake.voiceStreams;
    if (!stream) throw new Error("no voice stream was opened");
    const beforeListening = stream.microphoneFrames.length;
    expect(beforeListening).toBeGreaterThanOrEqual(3);
    conversation.setMuted(true);
    await Bun.sleep(200);
    const frames = stream.microphoneFrames;
    expect(frames.length).toBeGreaterThanOrEqual(beforeListening + 4);
    expect(frames.every((frame) => frame.length === 640 && frame.every((byte) => byte === 0))).toBe(
      true,
    );
    stream.end();
    await conversation.stop();
  });

  it("asks the service for a playback speed the user picks, as soon as it listens", async () => {
    fake.onVoiceStream = (stream) => {
      setTimeout(() => stream.send(voiceMessage({ status: { state: "LISTENING" } })), 50);
    };
    const { conversation } = start();
    conversation.setSpeed(1.5);
    await waitUntil(() => conversation.state() === "listening", "listening");
    conversation.setSpeed(0.75);
    const [stream] = fake.voiceStreams;
    if (!stream) throw new Error("no voice stream was opened");
    await waitUntil(() => stream.clientMessages(3).length === 2, "both speeds");
    expect(stream.clientMessages(3)).toEqual([
      settingsMessage({ playbackSpeed: 1.5 }),
      settingsMessage({ playbackSpeed: 0.75 }),
    ]);
    stream.end();
    await conversation.stop();
  });

  it("drops the reply the moment the service says the user cut it, and cancels the call when the user hangs up", async () => {
    fake.onVoiceStream = (stream) => replayVoiceStream(stream, appInterrupted);
    const requests: string[] = [];
    let cancelled = false;
    const { conversation, component, events } = start({
      run: (request, _reply, cancel) =>
        new Promise<void>((resolve) => {
          requests.push(request.text);
          cancel.addEventListener("abort", () => {
            cancelled = true;
            resolve();
          });
        }),
    });
    const captured = messagesOf(appInterrupted, "s2c").length;
    await waitUntil(() => requests.length === 1, "the work request");
    await waitUntil(
      () => words(events).filter((line) => line.endsWith(REPLY_CUT_MARK)).length === 2,
      "both cut replies",
      10_000,
    );
    expect(captured).toBeGreaterThan(200);
    expect(component.io.clears).toBeGreaterThanOrEqual(2);
    expect(
      events.flatMap((event) =>
        event.kind === "transcript" && event.interrupted ? [event.text] : [],
      ),
    ).toEqual(
      words(events).flatMap((line) => (line.endsWith(REPLY_CUT_MARK) ? [line.slice(7)] : [])),
    );
    expect(requests[0]?.startsWith("<voice_instructions>")).toBe(true);
    await waitUntil(() => {
      component.io.drain();
      return conversation.state() === "listening" && conversation.workPending();
    }, "the reply to play out");

    const [stream] = fake.voiceStreams;
    if (!stream) throw new Error("no voice stream was opened");
    const stopping = Date.now();
    await conversation.stop();
    expect(Date.now() - stopping).toBeLessThan(1_500);
    await waitUntil(() => stream.reset, "the cancelled call");
    expect(cancelled).toBe(true);
    // A cancelled call gets no summary from the service; the conversation's own lines stand.
    expect(await conversation.closed).toBeNull();
  });

  it("runs a task the voice hands over, reports each move, and stops one when the voice cancels", async () => {
    fake.onVoiceStream = (stream) => replayVoiceStream(stream, terminalTask);
    const texts: string[] = [];
    const speech: Array<readonly SpeechClip[]> = [];
    const { conversation, events } = start({
      run: (request, reply, cancel) => {
        texts.push(request.text);
        speech.push(request.speech ?? []);
        if (texts.length === 1) {
          const steps: WorkReply[] = [
            { kind: "step", step: { kind: "accepted" } },
            { kind: "step", step: { kind: "composing" } },
            { kind: "step", step: { kind: "message", text: "", tools: ["Bash"] } },
            {
              kind: "step",
              step: {
                kind: "tool",
                id: "call_1",
                name: "Bash",
                input: { command: "ls -la" },
                title: "List the folder",
                done: false,
              },
            },
            {
              kind: "step",
              step: {
                kind: "tool",
                id: "call_1",
                name: "Bash",
                input: { command: "ls -la" },
                title: "List the folder",
                done: true,
              },
            },
            { kind: "step", step: { kind: "composing" } },
            { kind: "step", step: { kind: "message", text: "The folder is empty.", tools: [] } },
            { kind: "final", text: "The folder is empty." },
          ];
          for (const step of steps) reply(step);
          return Promise.resolve();
        }
        return new Promise<void>((resolve) => {
          reply({ kind: "step", step: { kind: "accepted" } });
          cancel.addEventListener("abort", () => {
            reply({ kind: "final", text: "The work was cancelled.", failed: true });
            resolve();
          });
        });
      },
    });
    const [stream] = await waitFor(() => fake.voiceStreams);
    await waitUntil(() => texts.length === 2 && !conversation.workPending(), "the cancel", 15_000);
    await waitUntil(() => words(events).length === 8, "the last words", 15_000);

    const toolCall = { name: "Bash", argumentsJson: '{"command":"ls -la"}' };
    const firstRequest = texts[0] ?? "";
    const secondRequest = texts[1] ?? "";
    const [first, second] = handedOver(terminalTask);
    const ofStateCall = tunnelReplyMessage({ callId: 1, response: Buffer.alloc(0) }).subarray(0, 6);
    const updates = stream
      .clientMessages(4)
      .filter((reply) => reply.subarray(0, 1).equals(ofStateCall.subarray(0, 1)))
      .filter((reply) => reply.includes(Buffer.from(IDS.trajectoryId)));
    expect(texts).toEqual([first?.text ?? "", second?.text ?? ""]);
    expect(updates.slice(1)).toEqual([
      stateReply({ status: "RUNNING" }),
      stateReply({
        status: "RUNNING",
        steps: {
          changed: [
            {
              index: 2,
              step: {
                status: "DONE",
                userInput: {
                  text: firstRequest,
                  tags: first?.tags ?? [],
                },
              },
            },
          ],
          total: 3,
        },
      }),
      stateReply({
        status: "RUNNING",
        steps: { changed: [{ index: 3, step: { status: "GENERATING" } }], total: 4 },
      }),
      stateReply({
        status: "RUNNING",
        steps: {
          changed: [
            {
              index: 3,
              step: { status: "DONE", modelResponse: { text: "", toolNames: ["Bash"] } },
            },
          ],
          total: 4,
        },
      }),
      stateReply({
        status: "RUNNING",
        steps: { changed: [{ index: 4, step: { status: "PENDING", toolCall } }], total: 5 },
      }),
      stateReply({
        status: "RUNNING",
        steps: {
          changed: [
            {
              index: 4,
              step: {
                status: "DONE",
                toolCall,
                toolTitle: { prefix: "", text: "List the folder" },
              },
            },
          ],
          total: 5,
        },
      }),
      stateReply({
        status: "RUNNING",
        steps: { changed: [{ index: 5, step: { status: "GENERATING" } }], total: 6 },
      }),
      stateReply({
        status: "RUNNING",
        steps: {
          changed: [
            {
              index: 5,
              step: {
                status: "DONE",
                modelResponse: { text: "The folder is empty.", toolNames: [] },
              },
            },
          ],
          total: 6,
        },
      }),
      stateReply({ status: "IDLE", termination: "NO_TOOL_CALL" }),
      stateReply({ status: "IDLE" }),
      stateReply({ status: "RUNNING" }),
      stateReply({
        status: "RUNNING",
        steps: {
          changed: [
            {
              index: 6,
              step: {
                status: "DONE",
                userInput: { text: secondRequest, tags: second?.tags ?? [] },
              },
            },
          ],
          total: 7,
        },
      }),
      stateReply({ status: "CANCELING" }),
      stateReply({ status: "IDLE", termination: "USER_CANCELED" }),
      stateReply({ status: "IDLE" }),
    ]);
    const sizes = (clips: ReadonlyArray<{ data: Uint8Array }>): number[] =>
      clips.map((clip) => clip.data.length);
    expect(speech.map(sizes)).toEqual([sizes(first?.clips ?? []), sizes(second?.clips ?? [])]);
    expect(speech.flat().every((clip) => clip.mediaType === "audio/wav")).toBe(true);
    expect(speech[0]?.[0]?.data.length).toBe(89_324);
    expect(firstRequest.startsWith("<voice_instructions>")).toBe(true);
    expect(secondRequest.startsWith("<talker_agent_context>")).toBe(true);
    expect(words(events)).toContain(
      "model: You are welcome, it was good to talk with you today, have a calm and plea",
    );
    await conversation.stop();
  }, 30_000);

  it("keeps a reply whole when its sound arrives late", async () => {
    const half = { voice_audio: { bytes: 4_800 } };
    fake.onVoiceStream = (stream) => {
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
      stream.send(voiceMessage({ voice_transcript: { text: "One, two, ", seq: 1 } }));
      stream.send(voiceMessage({ audio_timing: { seq: 1, audio_ms: 200 } }));
      stream.send(voiceMessage(half));
      setTimeout(() => {
        stream.send(voiceMessage({ voice_transcript: { text: "three.", seq: 1, audio_ms: 100 } }));
        stream.send(voiceMessage(half));
      }, 450);
    };
    const { conversation, component, events } = start();
    await waitUntil(() => conversation.state() === "speaking", "the reply");
    await Bun.sleep(350);
    expect(conversation.state()).toBe("speaking");
    expect(words(events)).toEqual([]);
    await waitUntil(() => {
      component.io.drain();
      return conversation.state() === "listening";
    }, "the reply to play out");
    expect(words(events)).toEqual(["model: One, two, three."]);
    fake.voiceStreams[0]?.end();
    await conversation.stop();
  });

  it("closes a reply on its own when playback speed is above or below 1x", async () => {
    const audioTiming = (reply: number, audioMs: number, speed: number): Buffer =>
      messageField(1, [
        messageField(10, [varintField(1, reply), varintField(2, audioMs), doubleField(3, speed)]),
      ]);
    fake.onVoiceStream = (stream) => {
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
      stream.send(voiceMessage({ voice_transcript: { text: "Fast reply.", seq: 1 } }));
      // 300 ms announced at 1x arrives as 200 ms of PCM (9,600 bytes) at 1.5x.
      stream.send(audioTiming(1, 300, 1.5));
      stream.send(voiceMessage({ voice_audio: { bytes: 9_600 } }));
    };
    const fast = start(idle, FACTS, { playbackSpeed: 1.5 });
    await waitUntil(() => fast.conversation.state() === "speaking", "fast reply speaking");
    await waitUntil(() => {
      fast.component.io.drain();
      return fast.conversation.state() === "listening";
    }, "fast reply closes without waiting for next user turn");
    expect(words(fast.events)).toEqual(["model: Fast reply."]);
    fake.voiceStreams[0]?.end();
    await fast.conversation.stop();

    // At 0.75x, 300 ms announced at 1x takes 400 ms of PCM (19,200 bytes): half is not whole yet.
    fake.onVoiceStream = (stream) => {
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
      stream.send(voiceMessage({ voice_transcript: { text: "Slow reply.", seq: 1 } }));
      stream.send(audioTiming(1, 300, 0.75));
      stream.send(voiceMessage({ voice_audio: { bytes: 14_400 } }));
      setTimeout(() => {
        stream.send(voiceMessage({ voice_audio: { bytes: 4_800 } }));
      }, 300);
    };
    const slow = start(idle, FACTS, { playbackSpeed: 0.75 });
    await waitUntil(() => slow.conversation.state() === "speaking", "slow reply speaking");
    await Bun.sleep(200);
    expect(words(slow.events)).toEqual([]);
    await waitUntil(() => {
      slow.component.io.drain();
      return slow.conversation.state() === "listening";
    }, "slow reply closes after full stretched audio arrives");
    expect(words(slow.events)).toEqual(["model: Slow reply."]);
    fake.voiceStreams[1]?.end();
    await slow.conversation.stop();
  });

  it("cleans stray leading punctuation and spaces before punctuation from split user speech", () => {
    expect(cleanUserSpeech(". Shall we start?")).toBe("Shall we start?");
    expect(cleanUserSpeech("Right, I need the list , is it ready?")).toBe(
      "Right, I need the list, is it ready?",
    );
    expect(cleanUserSpeech("  Hello world!  ")).toBe("Hello world!");
  });

  it("reports typed session turns over the state tunnel while the call runs", async () => {
    fake.onVoiceStream = (stream) => {
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
      stream.send(bareCall(1, 1));
    };
    const { conversation } = start();
    await waitUntil(() => conversation.state() === "listening", "listening");
    const [stream] = fake.voiceStreams;
    if (!stream) throw new Error("no voice stream was opened");
    await waitUntil(() => stream.clientMessages(4).length >= 1, "initial state reply");

    conversation.reportSession({ kind: "activity", running: true });
    conversation.reportSession({ kind: "message", text: "Typed prompt" });
    conversation.reportSession({ kind: "answer", text: "Typed answer." });
    conversation.reportSession({ kind: "activity", running: false });

    await waitUntil(() => stream.clientMessages(4).length >= 6, "typed turn state updates");
    const replies = stream.clientMessages(4).slice(1);
    expect(replies[0]).toEqual(stateReply({ status: "RUNNING" }));
    expect(replies.at(-2)).toEqual(stateReply({ status: "IDLE", termination: "NO_TOOL_CALL" }));
    expect(replies.at(-1)).toEqual(stateReply({ status: "IDLE" }));
    stream.end();
    await conversation.stop();
  });

  it("answers a request to act on a prompt with a refusal, and a call it does not know likewise", async () => {
    fake.onVoiceStream = (stream) => {
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
      stream.send(bareCall(8, HANDLE_CASCADE_USER_INTERACTION));
      stream.send(bareCall(9, UNKNOWN_METHOD));
    };
    const requests: string[] = [];
    const { conversation } = start({
      run: async (request) => {
        requests.push(request.id);
      },
    });
    await waitUntil(() => conversation.state() === "listening", "listening");
    const [stream] = fake.voiceStreams;
    if (!stream) throw new Error("no voice stream was opened");
    await waitUntil(() => stream.clientMessages(4).length === 2, "the answers");
    expect(stream.clientMessages(4)).toEqual([
      tunnelReplyMessage({ callId: 8, end: { code: 12, message: "not supported" } }),
      tunnelReplyMessage({ callId: 9, end: { code: 12, message: "not supported" } }),
    ]);
    expect(requests).toEqual([]);
    stream.end();
    await conversation.stop();
  });

  it("ends with the service's words when it refuses, opens no second stream and no microphone", async () => {
    fake.onVoiceStream = (stream) => {
      stream.send(voiceMessage({ status: { state: "STARTING" } }));
      stream.send(failedStatus(ACCESS_DENIED, "Voice is not for you"));
    };
    const { conversation, component, events } = start();
    expect(await conversation.ended).toBe("Voice is not for you");
    await Bun.sleep(100);
    expect(fake.voiceStreams).toHaveLength(1);
    expect(component.io.inputOpen).toBe(false);
    expect(states(events)).toEqual(["connecting", "ended"]);
  });

  it("ends with the status the service closes the stream with", async () => {
    fake.onVoiceStream = (stream) => stream.end(7, "voice relay is not enabled for this account");
    const { conversation } = start();
    expect(await conversation.ended).toBe(
      "Antigravity voice ended: voice relay is not enabled for this account",
    );
    expect(fake.voiceStreams).toHaveLength(1);
  });

  it("asks nothing of the voice service while the account's flag is off", async () => {
    const { conversation } = start(idle, { ...FACTS, enabled: false });
    expect(await conversation.ended).toBe(VOICE_NOT_OFFERED);
    expect(fake.voiceStreams).toHaveLength(0);
    expect(fake.transcriptionStreams).toHaveLength(0);
  });
});

describe("the recording that comes with handed-over work", () => {
  const clip = (mimeType: string, bytes: number) => ({
    mimeType,
    data: Buffer.alloc(bytes, 1),
    durationSeconds: bytes / 32_000,
  });
  const message = (clips: WorkMessage["clips"]): WorkMessage => ({
    conversationId: IDS.conversationId,
    text: "placeholder request",
    clips,
    tags: [],
  });

  it("keeps wave recordings, and leaves them all out when together they pass the limit", () => {
    expect(
      speechOf(message([clip("audio/wav", 1_000), clip("image/png", 10), clip("audio/wav", 0)])),
    ).toEqual([
      { mediaType: "audio/wav", data: Buffer.alloc(1_000, 1), durationSeconds: 1_000 / 32_000 },
    ]);
    const half = SPEECH_LIMIT_BYTES / 2;
    expect(speechOf(message([clip("audio/wav", half), clip("audio/wav", half)]))).toHaveLength(2);
    expect(speechOf(message([clip("audio/wav", half), clip("audio/wav", half + 1)]))).toEqual([]);
  });
});

describe("the transcription stream beside the conversation", () => {
  const recogniserReplies = (stream: FakeStream): void => {
    for (const event of messagesOf(appRecogniser, "s2c").slice(0, 8)) {
      stream.send(encodeCapturedMessage(event));
    }
  };

  it("streams what the microphone hears, forwards the words, and ends the turn on the final speech", async () => {
    let voice: FakeStream | null = null;
    fake.onVoiceStream = (stream) => {
      voice = stream;
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
    };
    const { conversation, component } = start();
    await waitUntil(() => conversation.state() === "listening", "listening");
    const [recogniser] = await waitFor(() => fake.transcriptionStreams);
    const stream = voice as FakeStream | null;
    if (!stream) throw new Error("no voice stream was opened");
    await waitUntil(() => recogniser.received.length >= 1, "the recogniser setup");
    expect(recogniser.received[0]).toEqual(
      transcriptionSetupMessage("models/placeholder-transcriber"),
    );

    component.io.speak(tone(48_000, 200));
    await waitUntil(() => recogniser.received.length >= 5, "the heard frames");
    const heard = recogniser.received.length;
    component.io.speak(new Float32Array(48_000));
    await waitUntil(() => stream.microphoneFrames.length >= 29, "the silent frames");
    await Bun.sleep(50);
    // The resampler's tail may carry the tone into the first silent frames, never beyond.
    expect(recogniser.received.length).toBeLessThanOrEqual(heard + 2);
    const audioLength = transcriptionAudioMessage(new Uint8Array(640)).length;
    expect(recogniser.received.slice(1, heard).every((sent) => sent.length === audioLength)).toBe(
      true,
    );
    recogniserReplies(recogniser);
    await waitUntil(() => stream.clientMessages(5).length >= 4, "the forwarded words");
    expect(stream.clientMessages(5)).toEqual([
      userTranscriptMessage("Pleas", false),
      userTranscriptMessage("Please", false),
      userTranscriptMessage("Please show me what is in", false),
      userTranscriptMessage("Show me the ", true),
    ]);

    stream.send(voiceMessage({ user_speech: { text: "Show me the files.", seq: 1 } }));
    const turnEnd = transcriptionTurnEndMessage();
    await waitUntil(() => recogniser.received.at(-1)?.equals(turnEnd) === true, "the turn end");
    expect(recogniser.received.filter((sent) => sent.equals(turnEnd))).toHaveLength(1);
    stream.end();
    await conversation.stop();
    await waitUntil(() => recogniser.reset, "the recogniser reset");
  });

  it("leaves the recogniser's turn open when the service closes a turn the user already resumed", async () => {
    let voice: FakeStream | null = null;
    fake.onVoiceStream = (stream) => {
      voice = stream;
      stream.send(voiceMessage({ status: { state: "LISTENING" } }));
    };
    const { conversation, events } = start();
    await waitUntil(() => conversation.state() === "listening", "listening");
    const [recogniser] = await waitFor(() => fake.transcriptionStreams);
    const stream = voice as FakeStream | null;
    if (!stream) throw new Error("no voice stream was opened");
    const activity = (type: string): Buffer =>
      voiceMessage({
        event: { event_name: "voice_activity", attributes: [{ key: "type", value: type }] },
      });
    const turnEnds = (): number =>
      recogniser.received.filter((sent) => sent.equals(transcriptionTurnEndMessage())).length;

    stream.send(activity("SPEECH_STARTED"));
    stream.send(activity("SPEECH_ENDED"));
    stream.send(activity("SPEECH_STARTED"));
    stream.send(voiceMessage({ user_speech: { text: "I need the list.", seq: 1 } }));
    await waitUntil(() => words(events).length === 1, "the first final");
    expect(turnEnds()).toBe(0);

    stream.send(activity("SPEECH_ENDED"));
    stream.send(voiceMessage({ user_speech: { text: "I need the list. Is it ready?", seq: 1 } }));
    await waitUntil(() => turnEnds() === 1, "the turn end");
    expect(words(events)).toEqual([
      "user: I need the list.",
      "user: I need the list. Is it ready?",
    ]);
    stream.end();
    await conversation.stop();
  });

  it("goes on without it when the switch turns it off, and says so in the setup", async () => {
    process.env[TRANSCRIPTION_SWITCH] = "off";
    fake.onVoiceStream = (stream) => stream.send(voiceMessage({ status: { state: "LISTENING" } }));
    const { conversation } = start();
    await waitUntil(() => conversation.state() === "listening", "listening");
    const [stream] = fake.voiceStreams;
    expect(fake.transcriptionStreams).toHaveLength(0);
    expect(stream?.received[0]).toEqual(
      setupMessage({
        conversationId: IDS.conversationId,
        voice: "Fola",
        planModel: 1437,
        playbackSpeed: 1,
        sendsUserTranscript: false,
        speakProgress: false,
      }),
    );
    stream?.end();
    await conversation.stop();
  });

  it("sends configured voice and speed in setup and falls back to defaults for unknown values", async () => {
    process.env[TRANSCRIPTION_SWITCH] = "off";
    fake.onVoiceStream = (stream) => stream.send(voiceMessage({ status: { state: "LISTENING" } }));

    const configured = start(idle, FACTS, { voice: "Arlo", playbackSpeed: 1.5, language: "pt-BR" });
    await waitUntil(() => configured.conversation.state() === "listening", "configured listening");
    expect(fake.voiceStreams[0]?.received[0]).toEqual(
      setupMessage({
        conversationId: IDS.conversationId,
        voice: "Arlo",
        planModel: 1437,
        playbackSpeed: 1.5,
        sendsUserTranscript: false,
        speakProgress: false,
        language: "pt-BR",
      }),
    );
    fake.voiceStreams[0]?.end();
    await configured.conversation.stop();

    const fallback = start(idle, FACTS, { voice: "RetiredVoice", playbackSpeed: 9 });
    await waitUntil(() => fallback.conversation.state() === "listening", "fallback listening");
    expect(fake.voiceStreams[1]?.received[0]).toEqual(
      setupMessage({
        conversationId: IDS.conversationId,
        voice: "Fola",
        planModel: 1437,
        playbackSpeed: 1,
        sendsUserTranscript: false,
        speakProgress: false,
      }),
    );
    fake.voiceStreams[1]?.end();
    await fallback.conversation.stop();
  });
});

async function waitFor<T>(list: () => T[]): Promise<[T]> {
  await waitUntil(() => list().length > 0, "the stream");
  const [first] = list();
  if (first === undefined) throw new Error("nothing arrived");
  return [first];
}
