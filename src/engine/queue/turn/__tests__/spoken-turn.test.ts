import { describe, expect, it } from "bun:test";
import { turnIsSpoken } from "@/engine/queue/turn/spoken-turn.ts";
import type { SessionRecord } from "@/engine/session/index.ts";

const TS = "2026-01-01T00:00:00.000Z";
const words = (content: string, fromVoice = false): SessionRecord => ({
  type: "user_message",
  ts: TS,
  content,
  ...(fromVoice ? { fromVoice: true } : {}),
});
const note: SessionRecord = {
  type: "user_message",
  ts: TS,
  content: "placeholder note",
  isMeta: true,
  modelOnly: true,
};
const says: SessionRecord = { type: "assistant_message", ts: TS, content: "Working on it." };

describe("whether the turn's words were spoken", () => {
  it("is true when the last words were spoken, past notes and replies written after them", () => {
    expect(turnIsSpoken([words("Typed."), words("Spoken.", true), note, says])).toBe(true);
  });

  it("is false when the last words were typed", () => {
    expect(turnIsSpoken([words("Spoken.", true), words("Typed."), says])).toBe(false);
  });

  it("is false when the session has no words yet", () => {
    expect(turnIsSpoken([says])).toBe(false);
  });

  it("is true when a spoken message joined mid-turn even if a typed queued message also joined", () => {
    const call: SessionRecord = {
      type: "tool_call",
      ts: TS,
      tool_name: "Bash",
      args: {},
      call_id: "c1",
    };
    const result: SessionRecord = {
      type: "tool_result",
      ts: TS,
      call_id: "c1",
      result: "ok",
      is_error: false,
    };
    expect(
      turnIsSpoken([
        words("Typed opener."),
        call,
        result,
        { type: "user_message", ts: TS, content: "Spoken join.", fromVoice: true, queueId: "q1" },
        { type: "user_message", ts: TS, content: "Typed join.", queueId: "q2" },
      ]),
    ).toBe(true);
    expect(
      turnIsSpoken([
        words("Spoken opener.", true),
        says,
        { type: "user_message", ts: TS, content: "Promoted typed turn.", queueId: "q3" },
      ]),
    ).toBe(false);
  });
});
