import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resetDevtoolsForTest } from "@/devtools/config.ts";
import { CLAUDE_CODE_VERSION } from "@/engine/contract/wire-version.ts";
import type { CallSignal } from "@/engine/voice/conversation/contract.ts";
import { revisedLineIndex } from "@/engine/voice/conversation/utterance.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import {
  agentChatLineResultFrame,
  agentChatRowsFrame,
  agentPeerFrame,
  clientMetricsFrame,
  clockSyncPingFrame,
  closeStreamFrame,
  keepAliveFrame,
  mediaOfferFrame,
  playbackCompleteFrame,
  VoiceFrameReader,
  voiceCallUrl,
  voiceSocketHeaders,
} from "../wire.ts";

const ORG_ID = "00000000-0000-4000-8000-000000000000";
const SESSION_ID = "00000000-0000-4000-8000-000000000001";
const originalDevtools = process.env.OTHERSIDE_DEVTOOLS_CONFIG;
const tempDirs: string[] = [];

afterEach(() => {
  if (originalDevtools === undefined) delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
  else process.env.OTHERSIDE_DEVTOOLS_CONFIG = originalDevtools;
  resetDevtoolsForTest();
  for (const dir of tempDirs.splice(0)) removeScratch(dir);
});

describe("Anthropic voice call URL and upgrade headers", () => {
  it("builds the socket URL with exact path, parameter order and encoding", () => {
    delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    resetDevtoolsForTest();
    const url = voiceCallUrl({
      organizationUuid: ORG_ID,
      sessionId: SESSION_ID,
      timezone: "Etc/UTC",
    });
    expect(url).toBe(
      `wss://api.anthropic.com/api/ws/voice/webrtc/app/organizations/${ORG_ID}/agent_chat` +
        "?capabilities=webrtc_media%2Cagent_peer%2Cagent_chat_store%2Cagent_chat_marks" +
        "&agent_path=local" +
        "&agent_chat=code-local" +
        `&agent_subject=${SESSION_ID}` +
        "&connect_reason=initial" +
        "&client_platform=claude_code_cli" +
        "&entry_source=code_composer" +
        "&timezone=Etc%2FUTC",
    );
  });

  it("builds the same URL, byte for byte, when no language, voice or speed is given", () => {
    delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    resetDevtoolsForTest();
    const plain = { organizationUuid: ORG_ID, sessionId: SESSION_ID, timezone: "Etc/UTC" };
    const url = voiceCallUrl(plain);
    expect(url.endsWith("&entry_source=code_composer&timezone=Etc%2FUTC")).toBe(true);
    expect(new URL(url).searchParams.has("language")).toBe(false);
    expect(new URL(url).searchParams.has("voice")).toBe(false);
    expect(new URL(url).searchParams.has("tts_speed")).toBe(false);
  });

  it("appends language, voice and a two-decimal speed after the unchanged parameters", () => {
    delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    resetDevtoolsForTest();
    const plain = { organizationUuid: ORG_ID, sessionId: SESSION_ID, timezone: "Etc/UTC" };
    const url = voiceCallUrl({ ...plain, language: "pt-BR", voice: "pt-BR-suave", speed: 1.25 });
    expect(url).toBe(`${voiceCallUrl(plain)}&language=pt-BR&voice=pt-BR-suave&tts_speed=1.25`);
  });

  it("writes each of language, voice and speed only when it is given", () => {
    delete process.env.OTHERSIDE_DEVTOOLS_CONFIG;
    resetDevtoolsForTest();
    const plain = { organizationUuid: ORG_ID, sessionId: SESSION_ID, timezone: "Etc/UTC" };
    const base = voiceCallUrl(plain);
    expect(voiceCallUrl({ ...plain, language: "en" })).toBe(`${base}&language=en`);
    expect(voiceCallUrl({ ...plain, voice: "buttery" })).toBe(`${base}&voice=buttery`);
    expect(voiceCallUrl({ ...plain, speed: 1 })).toBe(`${base}&tts_speed=1.00`);
    expect(voiceCallUrl({ ...plain, speed: 0.75 })).toBe(`${base}&tts_speed=0.75`);
    expect(voiceCallUrl({ ...plain, speed: 1.5 })).toBe(`${base}&tts_speed=1.50`);
  });

  it("uses the devtools voiceCall override when configured", () => {
    const dir = mkdtempSync(join(tmpdir(), "anthropic-wire-"));
    tempDirs.push(dir);
    const configPath = join(dir, "devtools.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        version: 1,
        environment: {},
        providers: {
          anthropic: {
            voiceCall: "ws://127.0.0.1:41234/api/ws/voice/webrtc/app/organizations/",
          },
        },
      }),
    );
    process.env.OTHERSIDE_DEVTOOLS_CONFIG = configPath;
    resetDevtoolsForTest();

    const url = voiceCallUrl({
      organizationUuid: ORG_ID,
      sessionId: SESSION_ID,
      timezone: "Etc/UTC",
    });
    expect(
      url.startsWith(
        `ws://127.0.0.1:41234/api/ws/voice/webrtc/app/organizations/${ORG_ID}/agent_chat?`,
      ),
    ).toBe(true);
  });

  it("builds upgrade headers in exact order", () => {
    const headers = voiceSocketHeaders("placeholder-token");
    expect(Object.entries(headers)).toEqual([
      ["Authorization", "Bearer placeholder-token"],
      ["User-Agent", `claude-cli/${CLAUDE_CODE_VERSION} (external, cli)`],
      ["anthropic-client-platform", "claude_code_cli"],
      ["x-app", "cli"],
    ]);
  });
});

describe("Anthropic voice client frame builders", () => {
  it("serializes every client control frame with its exact shape", () => {
    expect(JSON.parse(mediaOfferFrame("v=0\r\n"))).toEqual({
      type: "media_offer",
      data: { sdp: "v=0\r\n" },
    });
    expect(JSON.parse(keepAliveFrame())).toEqual({ type: "keep_alive" });
    expect(JSON.parse(clockSyncPingFrame())).toEqual({ type: "clock_sync_ping" });
    expect(JSON.parse(agentChatRowsFrame(1))).toEqual({
      type: "agent_chat_rows",
      data: { read_id: 1, outcome: "read", rows: [] },
    });
    expect(JSON.parse(agentChatLineResultFrame("msg-1"))).toEqual({
      type: "agent_chat_line_result",
      data: { message_uuid: "msg-1", outcome: "taken" },
    });
    expect(JSON.parse(playbackCompleteFrame())).toEqual({ type: "playback_complete" });
    expect(
      JSON.parse(
        clientMetricsFrame({
          received_audio_reply_bps: 50_000,
          received_audio_reply_score: 0.9998,
          received_audio_reply_turn_id: "turn-1",
        }),
      ),
    ).toEqual({
      type: "client_metrics",
      data: {
        received_audio_reply_bps: 50_000,
        received_audio_reply_score: 0.9998,
        received_audio_reply_turn_id: "turn-1",
      },
    });
    expect(JSON.parse(closeStreamFrame())).toEqual({ type: "close_stream" });
    expect(JSON.parse(agentPeerFrame({ type: "agent.ack", up_to_seq: 2 }))).toEqual({
      type: "agent_peer",
      data: { type: "agent.ack", up_to_seq: 2 },
    });
  });
});

describe("Anthropic voice server frame reader", () => {
  it("hears a line sent twice only once, whatever the case of its id, and marks the repeat", () => {
    const reader = new VoiceFrameReader();
    const line = (messageUuid: string, speaker: string) =>
      JSON.stringify({
        type: "agent_chat_line",
        data: { message_uuid: messageUuid, speaker, text: "Placeholder words." },
      });

    expect(reader.read(line("MSG-user-1", "user"))).toMatchObject({
      kind: "chatLine",
      signal: { speaker: "user", final: true },
    });
    expect(reader.read(line("msg-USER-1", "user"))).toEqual({
      kind: "chatLine",
      messageUuid: "msg-USER-1",
      repeated: true,
    });
    expect(reader.read(line("msg-model-1", "assistant"))).toMatchObject({
      signal: { speaker: "model" },
    });
    expect(reader.read(line("msg-model-1", "assistant"))).toEqual({
      kind: "chatLine",
      messageUuid: "msg-model-1",
      repeated: true,
    });
  });

  it("does not count a line with no speaker it knows as taken", () => {
    const reader = new VoiceFrameReader();
    const unknownSpeaker = JSON.stringify({
      type: "agent_chat_line",
      data: { message_uuid: "msg-other-1", speaker: "placeholder", text: "Placeholder words." },
    });
    expect(reader.read(unknownSpeaker)).toEqual({ kind: "chatLine", messageUuid: "msg-other-1" });
    expect(reader.read(unknownSpeaker)).toEqual({ kind: "chatLine", messageUuid: "msg-other-1" });
  });

  it("tracks user utterances from transcription_start through transcript_interim to agent_chat_line", () => {
    const reader = new VoiceFrameReader();
    expect(reader.read(JSON.stringify({ type: "transcription_start" }))).toEqual({
      kind: "ignored",
    });
    const first = reader.read(
      JSON.stringify({ type: "transcript_interim", text: "hello", utterance_seq: 0 }),
    );
    const second = reader.read(
      JSON.stringify({ type: "transcript_interim", text: "hello world", utterance_seq: 1 }),
    );
    const final = reader.read(
      JSON.stringify({
        type: "agent_chat_line",
        data: { message_uuid: "msg-user-1", speaker: "user", text: "hello world." },
      }),
    );

    expect(first).toEqual({
      kind: "signal",
      signal: { kind: "speech", speaker: "user", turnId: "user-1", text: "hello", final: false },
    });
    expect(second).toEqual({
      kind: "signal",
      signal: {
        kind: "speech",
        speaker: "user",
        turnId: "user-1",
        text: "hello world",
        final: false,
      },
    });
    expect(final).toEqual({
      kind: "chatLine",
      messageUuid: "msg-user-1",
      signal: {
        kind: "speech",
        speaker: "user",
        turnId: "user-1",
        text: "hello world.",
        final: true,
        lineId: "msg-user-1",
      },
    });

    reader.read(JSON.stringify({ type: "transcription_start" }));
    const nextUtterance = reader.read(
      JSON.stringify({ type: "transcript_interim", text: "next", utterance_seq: 0 }),
    );
    expect(nextUtterance).toEqual({
      kind: "signal",
      signal: { kind: "speech", speaker: "user", turnId: "user-2", text: "next", final: false },
    });
  });

  it("names each user utterance apart, so every user final adds a line of its own", () => {
    const reader = new VoiceFrameReader();
    const userLine = (uuid: string, text: string) =>
      JSON.stringify({
        type: "agent_chat_line",
        data: { message_uuid: uuid, speaker: "user", text },
      });
    const frames = [
      JSON.stringify({ type: "transcription_start" }),
      JSON.stringify({ type: "transcript_interim", text: "Read it", utterance_seq: 0 }),
      userLine("msg-user-1", "Read it."),
      userLine("msg-user-2", "Read it."),
      JSON.stringify({ type: "transcription_start" }),
      userLine("msg-user-3", "Read it."),
    ];
    const finals = frames.flatMap((frame): Array<Extract<CallSignal, { kind: "speech" }>> => {
      const read = reader.read(frame);
      const signal = "signal" in read ? read.signal : undefined;
      return signal?.kind === "speech" && signal.final ? [signal] : [];
    });
    const kept: Array<Extract<CallSignal, { kind: "speech" }>> = [];
    for (const final of finals) {
      expect(revisedLineIndex(kept, final)).toBe(-1);
      kept.push(final);
    }
    expect(kept.map((final) => final.turnId)).toEqual(["user-1", "msg-user-2", "user-2"]);
  });

  it("accumulates model speech from message_sse deltas and closes on assistant agent_chat_line", () => {
    const reader = new VoiceFrameReader();
    expect(
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: {
            type: "message_start",
            data: { type: "message_start", message: { uuid: "msg-model-1", id: "msg-model-1" } },
          },
        }),
      ),
    ).toEqual({ kind: "ignored" });

    expect(
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: {
            type: "content_block_delta",
            data: { index: 0, delta: { type: "text_delta", text: "Sure, " } },
          },
        }),
      ),
    ).toEqual({
      kind: "signal",
      signal: {
        kind: "speech",
        speaker: "model",
        turnId: "msg-model-1",
        text: "Sure, ",
        final: false,
      },
    });

    expect(
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: {
            type: "content_block_delta",
            data: { index: 0, delta: { type: "text_delta", text: "I can help." } },
          },
        }),
      ),
    ).toEqual({
      kind: "signal",
      signal: {
        kind: "speech",
        speaker: "model",
        turnId: "msg-model-1",
        text: "Sure, I can help.",
        final: false,
      },
    });

    expect(
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: {
            type: "content_block_delta",
            data: { index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
          },
        }),
      ),
    ).toEqual({ kind: "ignored" });

    expect(
      reader.read(
        JSON.stringify({
          type: "agent_chat_line",
          data: { message_uuid: "msg-model-1", speaker: "assistant", text: "Sure, I can help." },
        }),
      ),
    ).toEqual({
      kind: "chatLine",
      messageUuid: "msg-model-1",
      signal: {
        kind: "speech",
        speaker: "model",
        turnId: "msg-model-1",
        text: "Sure, I can help.",
        final: true,
      },
    });
  });

  it("reads server_interrupt, message_limit, session init, media_answer, chat_read and playback frames", () => {
    const nowMs = 1_700_000_000_000;
    const reader = new VoiceFrameReader(() => nowMs);

    expect(
      reader.read(
        JSON.stringify({
          type: "session_server_initialized",
          data: { session_id: "sess-1", protocol: "2.1", media: "webrtc", agent_path: "local" },
        }),
      ),
    ).toEqual({
      kind: "initialized",
      sessionId: "sess-1",
      protocol: "2.1",
      media: "webrtc",
      agentPath: "local",
    });

    expect(reader.read(JSON.stringify({ type: "media_answer", data: { sdp: "v=0\r\n" } }))).toEqual(
      { kind: "mediaAnswer", sdp: "v=0\r\n" },
    );

    expect(reader.read(JSON.stringify({ type: "agent_chat_read", read_id: 7 }))).toEqual({
      kind: "chatRead",
      readId: 7,
    });

    expect(
      reader.read(JSON.stringify({ type: "playback_start", turn_id: "msg-1", kind: "reply" })),
    ).toEqual({ kind: "playbackStart", turnId: "msg-1" });

    expect(
      reader.read(JSON.stringify({ type: "playback_end", turn_id: "msg-1", kind: "reply" })),
    ).toEqual({ kind: "playbackEnd", turnId: "msg-1" });

    expect(reader.read(JSON.stringify({ type: "playback_stop" }))).toEqual({
      kind: "playbackStop",
    });

    expect(reader.read(JSON.stringify({ type: "server_interrupt" }))).toEqual({
      kind: "signal",
      signal: { kind: "interrupted" },
    });

    expect(
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: {
            type: "message_limit",
            data: { message_limit: { type: "reached", resetsAt: 1_700_000_300 } },
          },
        }),
      ),
    ).toEqual({
      kind: "signal",
      signal: {
        kind: "usage",
        usage: {
          audioMilliseconds: 0,
          limit: { status: "reached", resetSeconds: 300, reached: true },
        },
      },
    });
  });

  it("reports a limit status that is not exhausted without marking it reached", () => {
    const reader = new VoiceFrameReader();
    const read = (type: string) =>
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: { type: "message_limit", data: { message_limit: { type } } },
        }),
      );
    for (const type of ["within_limit", "approaching_limit"]) {
      expect(read(type)).toEqual({
        kind: "signal",
        signal: {
          kind: "usage",
          usage: { audioMilliseconds: 0, limit: { status: type, resetSeconds: null } },
        },
      });
    }
    expect(read("exceeded_limit")).toMatchObject({
      signal: { usage: { limit: { status: "exceeded_limit", reached: true } } },
    });
  });

  it("ignores malformed JSON and unknown frames", () => {
    const reader = new VoiceFrameReader();
    expect(reader.read("{not-json")).toEqual({ kind: "ignored" });
    expect(reader.read(JSON.stringify({ type: "tts_word", text: "hi", pts_ms: 0 }))).toEqual({
      kind: "ignored",
    });
  });

  it("signals playbackEnded when a new message_start replaces an unfinalized model turn", () => {
    const reader = new VoiceFrameReader();
    reader.read(
      JSON.stringify({
        type: "message_sse",
        event: {
          type: "message_start",
          data: { type: "message_start", message: { uuid: "msg-1", id: "msg-1" } },
        },
      }),
    );
    reader.read(
      JSON.stringify({
        type: "message_sse",
        event: {
          type: "content_block_delta",
          data: { index: 0, delta: { type: "text_delta", text: "First." } },
        },
      }),
    );
    expect(
      reader.read(
        JSON.stringify({
          type: "message_sse",
          event: {
            type: "message_start",
            data: { type: "message_start", message: { uuid: "msg-2", id: "msg-2" } },
          },
        }),
      ),
    ).toEqual({ kind: "signal", signal: { kind: "playbackEnded" } });
  });
});
