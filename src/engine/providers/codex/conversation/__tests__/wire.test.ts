import { describe, expect, it } from "bun:test";
import type { CallSignal } from "@/engine/voice/conversation/contract.ts";
import { revisedLineIndex } from "@/engine/voice/conversation/utterance.ts";
import { voiceConversationInstructions } from "@/harness/routines/voice-conversation/index.ts";
import { CODEX_VOICES, DEFAULT_VOICE, resolveCodexVoice } from "../voices.ts";
import {
  callCreateBody,
  callCreateHeaders,
  LiveFrameReader,
  VOICE_MODEL,
  type VoiceCallIdentity,
  workReplyFrame,
} from "../wire.ts";
import { delegationFrames, greetingFrames } from "./capture-script.ts";

function speech(
  frames: readonly Record<string, unknown>[],
): Array<Extract<CallSignal, { kind: "speech" }>> {
  const reader = new LiveFrameReader();
  return frames.flatMap((frame) => {
    const read = reader.read(JSON.stringify(frame));
    return read.kind === "signal" && read.signal.kind === "speech" ? [read.signal] : [];
  });
}

describe("the live socket's turns as the conversation hears them", () => {
  it("grows the user's words piece by piece instead of replacing them with each piece", () => {
    const user = speech(delegationFrames()).filter((signal) => signal.speaker === "user");
    expect(user.map((signal) => [signal.text, signal.final])).toEqual([
      [" Hello.", false],
      [" Hello. What is", false],
      [" Hello. What is this project", false],
      [" Hello. What is this project about?", false],
      [" Hello. What is this project about?", true],
    ]);
  });

  it("grows the model's words the same way, and closes each turn with its whole text", () => {
    const model = speech(greetingFrames()).filter((signal) => signal.speaker === "model");
    expect(model.map((signal) => [signal.text, signal.final])).toEqual([
      [" Hi", false],
      [" Hi! How are you?", false],
      [" Hi! How are you?", true],
    ]);
  });

  it("names each user turn apart, so every user final adds a line of its own", () => {
    const userTurn = (id: string) => ({
      type: "turn.done",
      turn: { id, role: "user", transcript: " Read it." },
    });
    const finals = speech([
      ...delegationFrames(),
      userTurn("turn_placeholder_user_4"),
      userTurn("turn_placeholder_user_5"),
    ]).filter((signal) => signal.speaker === "user" && signal.final);
    const kept: Array<Extract<CallSignal, { kind: "speech" }>> = [];
    for (const final of finals) {
      expect(revisedLineIndex(kept, final)).toBe(-1);
      kept.push(final);
    }
    expect(kept).toHaveLength(3);
  });

  it("forgets a finished turn, so a late piece for it is not shown", () => {
    const reader = new LiveFrameReader();
    const frames = greetingFrames();
    for (const frame of frames) reader.read(JSON.stringify(frame));
    const late = reader.read(
      JSON.stringify({ type: "turn.delta", delta: " again", turn_id: "turn_placeholder_user_1" }),
    );
    expect(late).toEqual({ kind: "ignored" });
  });
});

describe("the session's replies to a delegation", () => {
  const sent = (frame: string | null): unknown => (frame === null ? null : JSON.parse(frame));

  it("closes a request with nothing to add on the speakable frame, marked silent", () => {
    expect(
      sent(workReplyFrame("item_work_1", { kind: "silent", reason: "nothing to add" })),
    ).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "item_work_1",
      channel: "speakable",
      content: [{ type: "input_text", text: "[SILENT] nothing to add" }],
    });
  });

  it("keeps progress on the commentary channel and the answer on the speakable one", () => {
    expect(sent(workReplyFrame("item_work_1", { kind: "progress", text: "Looking." }))).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "item_work_1",
      channel: "commentary",
      content: [{ type: "input_text", text: "[STATUS] Looking." }],
    });
    expect(sent(workReplyFrame("item_work_1", { kind: "final", text: "Done." }))).toEqual({
      type: "delegation.context.append",
      delegation_item_id: "item_work_1",
      channel: "speakable",
      content: [{ type: "input_text", text: "[COMPLETE] Done." }],
    });
  });

  it("carries none of the session's moves on the work, nor that it joined other work", () => {
    expect(workReplyFrame("item_work_1", { kind: "step", step: { kind: "accepted" } })).toBeNull();
    expect(
      workReplyFrame("item_work_1", {
        kind: "step",
        step: { kind: "message", text: "Looking.", tools: [] },
      }),
    ).toBeNull();
    expect(workReplyFrame("item_work_1", { kind: "joinedOthersWork" })).toBeNull();
  });
});

describe("call create body voice selection", () => {
  const identity: VoiceCallIdentity = {
    accessToken: "token-placeholder",
    accountId: "account-placeholder",
    threadId: "thread-placeholder",
    voiceSessionId: "session-placeholder",
    projectFolder: "/placeholder/project",
  };
  const offer =
    "v=0\r\na=candidate:1 1 udp 1 127.0.0.1 9 typ host\r\na=end-of-candidates\r\ns=-\r\n";

  it("matches the baseline create body byte for byte when voice is at its default", () => {
    const instructions = voiceConversationInstructions({ projectFolder: identity.projectFolder });
    const baseline = JSON.stringify({
      sdp: "v=0\r\ns=-\r\n",
      session: {
        audio: { output: { voice: "cove" } },
        delegation: { type: "client" },
        initial_items: [
          {
            type: "message",
            role: "developer",
            content: [{ type: "input_text", text: instructions }],
          },
        ],
        instructions,
        model: VOICE_MODEL,
        voice_session_id: identity.voiceSessionId,
      },
    });
    expect(callCreateBody(identity, offer)).toBe(baseline);
    expect(callCreateBody(identity, offer, undefined)).toBe(baseline);
    expect(callCreateBody(identity, offer, DEFAULT_VOICE)).toBe(baseline);
  });

  it("sends a known voice slug and falls back to the default for unknown values", () => {
    const chosen = JSON.parse(callCreateBody(identity, offer, "glimmer"));
    expect(chosen.session.audio.output.voice).toBe("glimmer");

    const unknown = JSON.parse(callCreateBody(identity, offer, "retired-voice"));
    expect(unknown.session.audio.output.voice).toBe(DEFAULT_VOICE);
    expect(resolveCodexVoice("rio")).toBe("rio");
    expect(resolveCodexVoice("not-a-voice")).toBe(DEFAULT_VOICE);
    expect(CODEX_VOICES.some((entry) => entry.voice === DEFAULT_VOICE)).toBe(true);
    expect(new Set(CODEX_VOICES.map((entry) => entry.voice)).size).toBe(CODEX_VOICES.length);
  });
});

describe("call create body language", () => {
  const identity: VoiceCallIdentity = {
    accessToken: "token-placeholder",
    accountId: "account-placeholder",
    threadId: "thread-placeholder",
    voiceSessionId: "session-placeholder",
    projectFolder: "/placeholder/project",
  };
  const offer = "v=0\r\ns=-\r\n";

  it("sends the same body without a language as with the field left unset", () => {
    expect(callCreateBody({ ...identity, language: undefined }, offer)).toBe(
      callCreateBody(identity, offer),
    );
  });

  it("tells the voice the language in both places the instructions go, with identical text", () => {
    const body = JSON.parse(callCreateBody({ ...identity, language: "pt-BR" }, offer));
    const instructions = voiceConversationInstructions({
      projectFolder: identity.projectFolder,
      language: "pt-BR",
    });
    expect(instructions).toContain("Speak Brazilian Portuguese (pt-BR) from your very first words");
    expect(body.session.instructions).toBe(instructions);
    expect(body.session.initial_items[0].content[0].text).toBe(instructions);
  });

  it("changes nothing in the body but the instruction text", () => {
    const withLanguage = JSON.parse(callCreateBody({ ...identity, language: "pt-BR" }, offer));
    const without = JSON.parse(callCreateBody(identity, offer));
    withLanguage.session.instructions = without.session.instructions;
    withLanguage.session.initial_items = without.session.initial_items;
    expect(JSON.stringify(withLanguage)).toBe(JSON.stringify(without));
  });

  it("keeps the call create headers the same with a language", () => {
    expect(callCreateHeaders({ ...identity, language: "pt-BR" })).toEqual(
      callCreateHeaders(identity),
    );
  });
});
