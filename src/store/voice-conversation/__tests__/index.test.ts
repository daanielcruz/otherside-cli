import { afterEach, describe, expect, it } from "bun:test";
import {
  voiceConversationActions,
  voiceConversationStore,
} from "@/store/voice-conversation/index.ts";

afterEach(() => {
  voiceConversationActions.reset();
});

describe("voiceConversationStore", () => {
  it("tracks forming lines per speaker and promotes them on finalize", () => {
    voiceConversationActions.begin("Alpha");
    voiceConversationActions.setForming("user", "first draft");
    expect(voiceConversationStore.getState().forming).toEqual([
      { speaker: "user", text: "first draft" },
    ]);

    voiceConversationActions.setForming("user", "first draft refined");
    expect(voiceConversationStore.getState().forming).toEqual([
      { speaker: "user", text: "first draft refined" },
    ]);

    voiceConversationActions.setForming("model", "starting answer");
    expect(voiceConversationStore.getState().forming).toEqual([
      { speaker: "user", text: "first draft refined" },
      { speaker: "model", text: "starting answer" },
    ]);

    voiceConversationActions.finishLine({ speaker: "user", text: "first draft refined" });
    expect(voiceConversationStore.getState().lines).toEqual([
      { speaker: "user", text: "first draft refined" },
    ]);
    expect(voiceConversationStore.getState().forming).toEqual([
      { speaker: "model", text: "starting answer" },
    ]);

    voiceConversationActions.finishLine({ speaker: "model", text: "  " });
    expect(voiceConversationStore.getState().forming).toEqual([]);
    expect(voiceConversationStore.getState().lines).toHaveLength(1);
  });

  it("replaces the latest user line's words with a later final of the same utterance", () => {
    voiceConversationActions.begin("Alpha");
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "I need the list.",
      turnId: "utterance-1",
    });
    voiceConversationActions.setForming("user", "I need the list. Is it ready");
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "I need the list. Is it ready for today?",
      turnId: "utterance-1",
    });
    expect(voiceConversationStore.getState().lines).toEqual([
      {
        speaker: "user",
        text: "I need the list. Is it ready for today?",
        turnId: "utterance-1",
      },
    ]);
    expect(voiceConversationStore.getState().forming).toEqual([]);
  });

  it("adds a line for each final whose utterance differs from the latest user line's", () => {
    voiceConversationActions.begin("Alpha");
    voiceConversationActions.finishLine({ speaker: "user", text: "Hi.", turnId: "user-1" });
    voiceConversationActions.finishLine({ speaker: "model", text: "Hello.", turnId: "reply-1" });
    voiceConversationActions.finishLine({ speaker: "user", text: "Hi.", turnId: "user-2" });
    voiceConversationActions.finishLine({ speaker: "user", text: "Again.", turnId: "user-1" });
    expect(voiceConversationStore.getState().lines.map((line) => line.text)).toEqual([
      "Hi.",
      "Hello.",
      "Hi.",
      "Again.",
    ]);
  });

  it("merges adjacent cumulative user finals, propagates turnId, clears matching forming, and keeps repeats", () => {
    voiceConversationActions.begin("Alpha");
    voiceConversationActions.setForming("user", "Read the readme", "user-1");
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "Read the readme.",
      turnId: "user-1",
    });
    expect(voiceConversationStore.getState().forming).toEqual([]);

    voiceConversationActions.setForming("user", "Read the readme", "user-1");
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "Read the readme and run tests.",
      turnId: "user-2",
    });
    expect(voiceConversationStore.getState().lines).toEqual([
      { speaker: "user", text: "Read the readme and run tests.", turnId: "user-2" },
    ]);
    expect(voiceConversationStore.getState().forming).toEqual([]);

    // Even a mismatched forming turnId clears when a user line is revised.
    voiceConversationActions.setForming("model", "Working on it", "reply-0");
    voiceConversationActions.setForming("user", "Read the readme and run tests now", "user-stale");
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "Read the readme and run tests quickly.",
      turnId: "user-2",
    });
    expect(voiceConversationStore.getState().forming).toEqual([
      { speaker: "model", text: "Working on it", turnId: "reply-0" },
    ]);
    voiceConversationActions.finishLine({ speaker: "model", text: "  ", turnId: "reply-0" });

    // Exact repeat with a new turn id stays two lines.
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "Read the readme and run tests.",
      turnId: "user-3",
    });
    expect(voiceConversationStore.getState().lines).toHaveLength(2);

    // An intervening model line blocks adjacent extension.
    voiceConversationActions.finishLine({ speaker: "model", text: "Sure.", turnId: "reply-1" });
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "Read the readme and run tests carefully.",
      turnId: "user-4",
    });
    expect(voiceConversationStore.getState().lines).toHaveLength(4);
  });

  it("toggles panel visibility during a call and resets to shown on the next call", () => {
    voiceConversationActions.begin("Alpha");
    expect(voiceConversationStore.getState().panelVisible).toBe(true);

    voiceConversationActions.togglePanel();
    expect(voiceConversationStore.getState().panelVisible).toBe(false);

    voiceConversationActions.end();
    voiceConversationActions.begin("Alpha");
    expect(voiceConversationStore.getState().panelVisible).toBe(true);
  });

  it("clears the live panel when the call ends", () => {
    voiceConversationActions.begin("Alpha");
    voiceConversationActions.update({ state: "listening", startedAt: 1_000 });
    voiceConversationActions.finishLine({ speaker: "user", text: "placeholder question" });
    voiceConversationActions.finishLine({ speaker: "model", text: "placeholder answer" });
    voiceConversationActions.end();

    expect(voiceConversationStore.getState().active).toBe(false);
    expect(voiceConversationStore.getState().lines).toEqual([]);
  });
});
