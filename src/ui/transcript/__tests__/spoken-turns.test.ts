import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { transcriptActions } from "@/store/transcript/index.ts";
import { transcriptLiveActions } from "@/store/transcript/live.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import {
  readSpokenTurns,
  splitSpokenText,
  spokenLiveEntries,
} from "@/ui/transcript/spoken-turns.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const REQUEST: TranscriptEntry = {
  id: "u_1",
  kind: "user",
  text: "Read the notes file.",
  spokenBy: "user",
};

describe("which entries a spoken conversation holds", () => {
  it("takes nothing from a session that has no spoken line", () => {
    const entries: TranscriptEntry[] = [
      { id: "u_1", kind: "user", text: "hello" },
      { id: "a_1", kind: "assistant", text: "Hi." },
    ];
    const turns = readSpokenTurns(entries);

    expect(entries.map((entry) => turns.partOf(entry))).toEqual([undefined, undefined]);
    expect(turns.tail.open).toBe(false);
  });

  it("ends the spoken turn at the line that closes it, so later turns read as before", () => {
    const closing: TranscriptEntry = {
      id: "done",
      kind: "compact_done",
      text: "Floated for 1s",
      endsTurn: true,
    };
    const later: TranscriptEntry = { id: "a_cron", kind: "assistant", text: "Scheduled check." };
    const turns = readSpokenTurns([REQUEST, closing, later]);

    expect(turns.partOf(closing)).toEqual({ role: "detail" });
    expect(turns.partOf(later)).toBeUndefined();
    expect(turns.tail.open).toBe(false);
  });

  it("reads a line written after a helper started as detail, and says the outcome's line", () => {
    const sentence: TranscriptEntry = { id: "a_1", kind: "assistant", text: "Reading it now." };
    const call: TranscriptEntry = { id: "tool_call_1", kind: "tool", title: "Agent", text: "" };
    const stray: TranscriptEntry = { id: "a_2", kind: "assistant", text: "Still reading." };
    const turns = readSpokenTurns([REQUEST, sentence, call, stray]);

    expect(turns.partOf(sentence)).toEqual({ role: "said", speaker: "model" });
    expect(turns.partOf(stray)).toEqual({ role: "detail" });
    expect(turns.tail.helperStarted).toBe(true);

    const next: TranscriptEntry = { ...REQUEST, id: "u_next" };
    const answer: TranscriptEntry = { id: "a_3", kind: "assistant", text: "It has one line." };
    const later = readSpokenTurns([REQUEST, sentence, call, stray, next, answer]);
    expect(later.partOf(answer)).toEqual({ role: "said", speaker: "model" });
    expect(later.tail.helperStarted).toBe(false);
  });

  it("folds the rest of an answer once, however the stream cut it into entries", () => {
    const lead: TranscriptEntry = {
      id: "a_sc0",
      kind: "assistant",
      text: "The file has one line.\n\nMore:",
    };
    const first: TranscriptEntry = {
      id: "a_sc1",
      kind: "assistant",
      text: "- a",
      continuation: true,
    };
    const second: TranscriptEntry = { id: "a", kind: "assistant", text: "- b", continuation: true };
    const turns = readSpokenTurns([REQUEST, lead, first, second]);

    expect(turns.partOf(lead)).toEqual({ role: "said", speaker: "model" });
    expect(turns.partOf(first)).toEqual({ role: "written", folded: true });
    expect(turns.partOf(second)).toEqual({ role: "written", folded: true });
    expect(turns.tail).toEqual({ open: true, folded: true, helperStarted: false });
  });

  it("says the first line of a model line and keeps the rest as written", () => {
    expect(splitSpokenText("  Done.\n\n- one\n- two\n")).toEqual({
      said: "Done.",
      written: "- one\n- two",
    });
    expect(splitSpokenText("Just this.")).toEqual({ said: "Just this.", written: "" });
  });
});

describe("the text still streaming in a spoken turn", () => {
  it("is said aloud, and its reasoning waits for the expanded views", () => {
    const live = spokenLiveEntries({ open: true, folded: false, helperStarted: false }, [
      { kind: "thinking", text: "planning" },
      { kind: "assistant", text: "On it.\nThe rest" },
    ]);

    expect(live).toEqual([
      { kind: "thinking", text: "planning", shownIn: "expanded" },
      { kind: "spoken", speaker: "model", said: "On it.", written: "The rest" },
    ]);
  });

  it("is the written rest once the line it continues already folds", () => {
    const live = spokenLiveEntries({ open: true, folded: true, helperStarted: false }, [
      { kind: "assistant", text: "more detail", continuation: true },
    ]);

    expect(live).toEqual([
      { kind: "spoken", speaker: "model", said: "", written: "more detail", shownIn: "expanded" },
    ]);
  });

  it("reads as any other text outside a spoken turn", () => {
    const entries = [{ kind: "assistant" as const, text: "Typed answer." }];

    expect(
      spokenLiveEntries({ open: false, folded: false, helperStarted: false }, entries),
    ).toEqual(entries);
  });
});

describe("the main transcript while a spoken turn streams", () => {
  let view: StringViewTranscript | undefined;

  beforeEach(() => {
    transcriptActions.clear();
    transcriptLiveActions.reset();
  });

  afterEach(() => {
    view?.unmount();
    view = undefined;
    transcriptActions.clear();
    transcriptLiveActions.reset();
  });

  it("draws the streaming words under the voice mark and keeps the reasoning out", () => {
    transcriptActions.replace([REQUEST]);
    view = new StringViewTranscript();
    view.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
    transcriptLiveActions.setStreamingId("a_live");
    transcriptLiveActions.setStreamingThinking("weighing which file to read");
    transcriptLiveActions.setStreamingText("Reading it now.");

    const rows = view.render(80).map((row) => stripAnsi(row).trimEnd());

    expect(rows).toContain("∿ Reading it now.");
    expect(rows.join("\n")).not.toContain("weighing which file to read");
  });
});
