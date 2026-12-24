import { describe, expect, it } from "bun:test";
import { DEFAULT_VOICE_SPEED, resolveVoiceSpeed } from "@/kernel/std/types/voice-speed.ts";
import { doubleField, messageField, readFields, varintField } from "../protobuf.ts";
import {
  readTranscriptionMessage,
  transcriptionAudioMessage,
  transcriptionSetupMessage,
  transcriptionTurnEndMessage,
} from "../transcription-wire.ts";
import {
  type ModelCatalog,
  modelCatalogResponse,
  type ReportedStep,
  type RunStatus,
  readWorkMessage,
  requestedHistorySteps,
  type StateUpdate,
  type StepStatus,
  stateUpdateResponse,
  type TerminationReason,
} from "../tunnel-wire.ts";
import {
  DEFAULT_VOICE,
  microphoneMessage,
  modelNumber,
  readServerMessage,
  resolveVoiceName,
  settingsMessage,
  setupMessage,
  type TunnelReply,
  tunnelReplyMessage,
  userTranscriptMessage,
  type VoiceName,
  type VoiceServerMessage,
} from "../wire.ts";
import {
  at,
  CAPTURED_STREAMS,
  type CapturedMessage,
  encodeCaptured,
  encodeCapturedMessage,
  isMessage,
  type Json,
  type JsonObject,
  messagesOf,
  streamsOf,
} from "./captured-wire.ts";

const voiceStreams = [...streamsOf("app", "StreamVoice"), ...streamsOf("terminal", "StreamVoice")];
const fromService = voiceStreams.flatMap((stream) => messagesOf(stream, "s2c"));
// This client presents itself as the terminal client, so its messages compare with that capture.
const fromClient = streamsOf("terminal", "StreamVoice").flatMap((stream) =>
  messagesOf(stream, "c2s"),
);

function body(message: CapturedMessage): JsonObject {
  return message.msg.message as JsonObject;
}

function suffix(name: Json | undefined, prefix: string): string {
  return String(name).slice(prefix.length);
}

function reportedStep(step: JsonObject): ReportedStep {
  const toolCall = at(step, "metadata", "tool_call") as JsonObject | undefined;
  const userInput = step.user_input as JsonObject | undefined;
  const response = step.planner_response as JsonObject | undefined;
  const title = at(step, "generic", "result", "step_render_info") as JsonObject | undefined;
  return {
    status: suffix(step.status, "CORTEX_STEP_STATUS_") as StepStatus,
    ...(toolCall
      ? {
          toolCall: { name: String(toolCall.name), argumentsJson: String(toolCall.arguments_json) },
        }
      : {}),
    ...(userInput
      ? {
          userInput: {
            text: String(at((userInput.items as Json[])[0], "text")),
            tags: ((userInput.tags ?? []) as string[]).map(String),
          },
        }
      : {}),
    ...(response
      ? {
          modelResponse: {
            text: String(response.response ?? ""),
            toolNames: ((response.tool_calls ?? []) as JsonObject[]).map((call) =>
              String(call.name),
            ),
          },
        }
      : {}),
    ...(title
      ? {
          toolTitle: {
            prefix: String(title.title_prefix),
            text: String(at((title.title_parts as Json[])[0], "text")),
          },
        }
      : {}),
  };
}

function stateUpdate(update: JsonObject): StateUpdate {
  const stepsUpdate = at(update, "main_trajectory_update", "steps_update") as
    | JsonObject
    | undefined;
  const termination = at(update, "executor_metadata", "termination_reason");
  const indices = (stepsUpdate?.indices ?? []) as number[];
  const steps = (stepsUpdate?.steps ?? []) as JsonObject[];
  return {
    trajectoryId: String(update.trajectory_id),
    status: suffix(update.status, "CASCADE_RUN_STATUS_") as RunStatus,
    ...(termination
      ? { termination: suffix(termination, "EXECUTOR_TERMINATION_REASON_") as TerminationReason }
      : {}),
    ...(stepsUpdate
      ? {
          steps: {
            changed: steps.map((step, position) => ({
              index: indices[position] ?? 0,
              step: reportedStep(step),
            })),
            total: Number(stepsUpdate.total_length ?? 0),
          },
        }
      : {}),
  };
}

function modelCatalog(data: JsonObject): ModelCatalog {
  return {
    models: (data.client_model_configs as JsonObject[]).map((model) => ({
      label: String(model.label),
      modelNumber: modelNumber(String(at(model, "model_or_alias", "model"))) ?? 0,
      supportsImages: model.supports_images === true,
      quota: {
        remainingFraction: Number(at(model, "quota_info", "remaining_fraction") ?? 0),
        resetSeconds: Number(at(model, "quota_info", "reset_time", "seconds")),
      },
      tagTitle: String(model.tag_title ?? ""),
      tagDescription: String(model.tag_description ?? ""),
      mimeTypes: ((model.supported_mime_types ?? []) as JsonObject[]).map((entry) =>
        String(entry.key),
      ),
      modelId: String(model.model_id),
    })),
    sorts: (data.client_model_sorts as JsonObject[]).map((sort) => ({
      name: String(sort.name),
      groups: (sort.groups as JsonObject[]).map((group) => group.model_labels as string[]),
    })),
    defaultModelNumber: modelNumber(
      String(at(data, "default_override_model_config", "model_or_alias", "model")),
    ),
  };
}

/** What the product's encoder is given for a captured client message, or null when it never sends that shape. */
function productEncoding(message: CapturedMessage): Buffer | null {
  const content = body(message);
  if (content.mic_audio) {
    return microphoneMessage(Buffer.alloc(Number(at(content, "mic_audio", "bytes")), 1));
  }
  if (content.user_transcript) {
    const transcript = content.user_transcript as JsonObject;
    return userTranscriptMessage(String(transcript.text), transcript.is_final === true);
  }
  if (content.settings_update) {
    const model = modelNumber(String(at(content, "settings_update", "plan_model")));
    return model === null ? null : settingsMessage({ planModel: model });
  }
  if (content.setup) {
    const setup = content.setup as JsonObject;
    return setupMessage({
      conversationId: String(setup.cascade_id),
      voice: String(setup.voice) as VoiceName,
      planModel: modelNumber(String(setup.plan_model)),
      playbackSpeed: Number(setup.playback_speed ?? 1),
      sendsUserTranscript: setup.sends_user_transcript === true,
      speakProgress: false,
    });
  }
  const reply = content.language_server_reply as JsonObject;
  const callId = Number(reply.call_id);
  if (reply.end) {
    const end = reply.end as JsonObject;
    const answer: TunnelReply = {
      callId,
      end: { code: Number(end.code ?? 0), message: String(end.message ?? "") },
    };
    return tunnelReplyMessage(answer);
  }
  const response = reply.response as JsonObject;
  const value = response.value as JsonObject;
  const type = String(response.type);
  if (type.endsWith("StreamAgentStateUpdatesResponse")) {
    return tunnelReplyMessage({
      callId,
      response: stateUpdateResponse(stateUpdate(value.update as JsonObject)),
    });
  }
  if (type.endsWith("CascadeModelConfigData")) {
    // Tier lists are not in the model list this client reads, so it never sends them.
    for (const model of value.client_model_configs as JsonObject[]) delete model.allowed_tiers;
    return tunnelReplyMessage({ callId, response: modelCatalogResponse(modelCatalog(value)) });
  }
  return tunnelReplyMessage({ callId, response: Buffer.alloc(0) });
}

describe("the independent encoder reproduces the captured wire", () => {
  it("gives every captured message the length it had on the wire", () => {
    const messages = CAPTURED_STREAMS.flatMap((stream) => stream.events.filter(isMessage));
    expect(messages.length).toBeGreaterThan(900);
    const wrong = messages
      .filter((message) => encodeCapturedMessage(message).length !== message.len)
      .map((message) => `${message.type} line ${message.line}`);
    expect(wrong).toEqual([]);
  });
});

describe("messages to the voice service", () => {
  it("encodes every captured client message byte for byte", () => {
    let compared = 0;
    for (const message of fromClient) {
      // The model list is compared from a copy, since its tier lists are removed first.
      const copy = structuredClone(message);
      const encoded = productEncoding(copy);
      if (encoded === null) continue;
      compared += 1;
      const expected = encodeCapturedMessage(copy);
      if (!encoded.equals(expected)) {
        throw new Error(
          `the message at line ${message.line} of the ${message.type} capture differs`,
        );
      }
    }
    expect(compared).toBeGreaterThan(40);
  });

  it("keeps the captured sizes: 646 bytes for a 20 ms microphone message", () => {
    expect(microphoneMessage(Buffer.alloc(640)).length).toBe(646);
  });

  it("names the plan model by number and leaves out what the session does not set", () => {
    const setup = setupMessage({
      conversationId: "00000000-0000-4000-8000-000000000001",
      voice: "Cleo",
      planModel: null,
      playbackSpeed: 1.5,
      sendsUserTranscript: false,
      speakProgress: true,
      language: "pt-BR",
    });
    const fields = readFields(
      readFields(readFields(setup)[0]?.bytes ?? Buffer.alloc(0))[0]?.bytes ?? Buffer.alloc(0),
    );
    expect(fields.map((field) => field.number)).toEqual([1, 2, 5, 12, 13]);
    expect(fields[2]?.bytes?.readDoubleLE()).toBe(1.5);
    const hintFields = readFields(fields[4]?.bytes ?? Buffer.alloc(0));
    expect(
      hintFields.map((field) => [field.number, field.bytes?.toString("utf8") ?? field.value]),
    ).toEqual([
      [1, 3],
      [2, 1],
      [5, "pt-BR"],
    ]);
    expect(modelNumber("MODEL_PLACEHOLDER_M418")).toBe(1418);
    expect(modelNumber("MODEL_OPENAI_GPT_OSS_120B_MEDIUM")).toBe(342);
    expect(modelNumber("MODEL_NOT_LISTED")).toBeNull();
  });

  it("produces identical setup bytes for defaults and resolves an unknown voice or speed to them", () => {
    const baseline = setupMessage({
      conversationId: "00000000-0000-4000-8000-000000000001",
      voice: "Fola",
      planModel: 1418,
      playbackSpeed: 1,
      sendsUserTranscript: true,
      speakProgress: false,
    });
    const resolvedDefault = setupMessage({
      conversationId: "00000000-0000-4000-8000-000000000001",
      voice: resolveVoiceName(undefined),
      planModel: 1418,
      playbackSpeed: resolveVoiceSpeed(undefined),
      sendsUserTranscript: true,
      speakProgress: false,
    });
    expect(resolvedDefault.equals(baseline)).toBe(true);

    expect(resolveVoiceName("Arlo")).toBe("Arlo");
    expect(resolveVoiceName("RetiredVoice")).toBe(DEFAULT_VOICE);
    expect(resolveVoiceSpeed(1.25)).toBe(1.25);
    expect(resolveVoiceSpeed(1.75)).toBe(DEFAULT_VOICE_SPEED);
    expect(resolveVoiceSpeed(3.5)).toBe(DEFAULT_VOICE_SPEED);
  });
});

describe("messages from the voice service", () => {
  const decoded = fromService.map((message) => ({
    message,
    read: readServerMessage(encodeCapturedMessage(message)),
  }));

  function kinds(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const { read } of decoded) counts[read.kind] = (counts[read.kind] ?? 0) + 1;
    return counts;
  }

  it("reads every captured kind and none as unknown", () => {
    expect(kinds()).toEqual({
      audio: 238,
      audioTiming: 211,
      call: 16,
      chat: 2,
      clearAudio: 2,
      event: 42,
      status: 9,
      userSpeech: 59,
      voiceTranscript: 48,
    });
  });

  it("reads each field as captured", () => {
    for (const { message, read } of decoded) {
      const content = body(message);
      const expected = expectedReading(content);
      if (expected) expect(read).toEqual(expected);
    }
  });

  function expectedReading(content: JsonObject): VoiceServerMessage | null {
    if (content.status) {
      return {
        kind: "status",
        state: String(at(content, "status", "state")) as "LISTENING",
        failure: "FAILURE_REASON_UNSPECIFIED",
        message: "",
        attempt: 0,
        maxAttempts: 0,
      };
    }
    if (content.user_speech) {
      const speech = content.user_speech as JsonObject;
      return {
        kind: "userSpeech",
        text: String(speech.text ?? ""),
        utterance: Number(speech.seq ?? 0),
        interim: speech.interim === true,
      };
    }
    if (content.voice_transcript) {
      const transcript = content.voice_transcript as JsonObject;
      return {
        kind: "voiceTranscript",
        text: String(transcript.text),
        reply: Number(transcript.seq ?? 0),
        audioMilliseconds: Number(transcript.audio_ms ?? 0),
      };
    }
    if (content.audio_timing) {
      return {
        kind: "audioTiming",
        reply: Number(at(content, "audio_timing", "seq") ?? 0),
        audioMilliseconds: Number(at(content, "audio_timing", "audio_ms") ?? 0),
      };
    }
    if (content.clear_audio) return { kind: "clearAudio" };
    if (content.event) {
      const attributes = (at(content, "event", "attributes") ?? []) as JsonObject[];
      return {
        kind: "event",
        name: String(at(content, "event", "event_name")),
        attributes: new Map(attributes.map((entry) => [String(entry.key), String(entry.value)])),
      };
    }
    return null;
  }

  it("reads audio at its captured length", () => {
    for (const { message, read } of decoded) {
      if (read.kind !== "audio") continue;
      expect(read.pcm.length).toBe(Number(at(body(message), "voice_audio", "bytes")));
    }
  });

  it("reads the service's transcript with its start, its stop and the cut reply's spoken length", () => {
    const chats = decoded.flatMap(({ read }) => (read.kind === "chat" ? [read] : []));
    expect(chats.map((chat) => [chat.startedAt, chat.stoppedAt])).toEqual([
      [1_900_000_000_002, 1_900_000_019_268],
      [1_900_000_000_268, 1_900_000_111_002],
    ]);
    const lines = chats[1]?.lines ?? [];
    expect(lines.map((line) => line.role).slice(0, 3)).toEqual([
      "ROLE_USER",
      "ROLE_VOICE",
      "ROLE_HANDOFF",
    ]);
    const cut = lines.filter((line) => line.spokenChars !== null);
    expect(cut.map((line) => [line.spokenChars, line.text.length])).toEqual([[30, 135]]);
    expect(lines[0]?.time).toBe(1_900_000_003_268);
  });

  it("reads the calls the service makes, their methods and their cancellation", () => {
    const calls = decoded.flatMap(({ read }) => (read.kind === "call" ? [read.call] : []));
    const methods = calls.map((call) => (call.start ? call.start.method : "cancel"));
    expect(new Set(methods)).toEqual(
      new Set([
        "STREAM_AGENT_STATE_UPDATES",
        "GET_CASCADE_MODEL_CONFIG_DATA",
        "SEND_USER_CASCADE_MESSAGE",
        "CANCEL_CASCADE_INVOCATION",
        "cancel",
      ]),
    );
    const subscription = calls.find((call) => call.start?.method === "STREAM_AGENT_STATE_UPDATES");
    expect(requestedHistorySteps(subscription?.start?.request ?? Buffer.alloc(0))).toBe(400);
  });

  it("reads a work request: the text, the tags and the speech clip", () => {
    const calls = decoded.flatMap(({ read }) =>
      read.kind === "call" && read.call.start?.method === "SEND_USER_CASCADE_MESSAGE"
        ? [readWorkMessage(read.call.start.request)]
        : [],
    );
    expect(calls).toHaveLength(3);
    const first = calls[1];
    expect(first?.text.startsWith("<voice_instructions>\n")).toBe(true);
    expect(first?.text.endsWith("</talker_agent_context>")).toBe(true);
    expect(first?.tags).toEqual(["voice_turn", "voice_talker:Sure, I will lo"]);
    expect(first?.clips.map((clip) => [clip.mimeType, clip.data.length])).toEqual([
      ["audio/wav", 89_324],
    ]);
    expect(first?.clips[0]?.durationSeconds).toBe(2.5);
  });

  it("reads playbackSpeed on audioTiming when present and encodes trajectory errors", () => {
    const timed = messageField(1, [
      messageField(10, [varintField(1, 2), varintField(2, 4_850), doubleField(3, 1.5)]),
    ]);
    expect(readServerMessage(timed)).toEqual({
      kind: "audioTiming",
      reply: 2,
      audioMilliseconds: 4_850,
      playbackSpeed: 1.5,
    });

    const errored = stateUpdateResponse({
      trajectoryId: "00000000-0000-4000-8000-000000000009",
      status: "IDLE",
      error: { message: "Model is unavailable" },
    });
    const updateFields = readFields(readFields(errored)[0]?.bytes ?? Buffer.alloc(0));
    const trajectoryFields = readFields(
      updateFields.find((field) => field.number === 7)?.bytes ?? Buffer.alloc(0),
    );
    const errorFields = readFields(
      trajectoryFields.find((field) => field.number === 7)?.bytes ?? Buffer.alloc(0),
    );
    expect(errorFields.map((field) => field.bytes?.toString("utf8"))).toEqual([
      "Model is unavailable",
      "Model is unavailable",
    ]);
  });

  it("skips fields it does not know", () => {
    const status = encodeCaptured("google.gca.aicode.v1main.StreamVoiceResponse", {
      message: { status: { state: "LISTENING" } },
    });
    const inner = readFields(status)[0]?.bytes ?? Buffer.alloc(0);
    const unknownField = Buffer.from([0xf8, 0x07, 0x01]);
    const extended = Buffer.concat([inner, unknownField]);
    const wrapped = Buffer.concat([Buffer.from([0x0a, extended.length]), extended]);
    expect(readServerMessage(wrapped)).toMatchObject({ kind: "status", state: "LISTENING" });
    const unknownKind = Buffer.from([0x0a, 0x03, 0xf2, 0x07, 0x00]);
    expect(readServerMessage(unknownKind)).toEqual({ kind: "other", field: 126 });
  });
});

describe("the transcription stream's messages", () => {
  const [recogniser] = streamsOf("app", "BidiGenerateContent");
  const sent = recogniser ? messagesOf(recogniser, "c2s") : [];

  it("encodes the setup, an audio message and a turn end as captured", () => {
    const [setup, audio] = sent;
    if (!setup || !audio) throw new Error("the captured recogniser stream is missing");
    const model = String(at(setup.msg, "setup", "model"));
    expect(transcriptionSetupMessage(model)).toEqual(encodeCapturedMessage(setup));
    const bytes = Number(at(audio.msg, "realtime_input", "audio", "data", "bytes"));
    expect(transcriptionAudioMessage(Buffer.alloc(bytes, 1))).toEqual(encodeCapturedMessage(audio));
    const turnEnd = sent.find((message) => at(message.msg, "realtime_input", "audio_stream_end"));
    if (!turnEnd) throw new Error("no captured turn end");
    expect(transcriptionTurnEndMessage()).toEqual(encodeCapturedMessage(turnEnd));
  });

  it("reads interim and final words, and nothing from the other messages", () => {
    const read = (recogniser ? messagesOf(recogniser, "s2c") : [])
      .slice(0, 7)
      .map((message) => readTranscriptionMessage(encodeCapturedMessage(message)));
    expect(read).toEqual([
      { kind: "ready" },
      { kind: "other" },
      { kind: "text", text: "Pleas", final: false },
      { kind: "text", text: "Please", final: false },
      { kind: "text", text: "Please show me what is in", final: false },
      { kind: "text", text: "Show me the ", final: true },
      { kind: "other" },
    ]);
  });
});
