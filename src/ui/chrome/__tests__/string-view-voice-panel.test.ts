import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { generatorActiveRef, turnStartedAtRef } from "@/store/turn-run/index.ts";
import {
  voiceConversationActions,
  voiceConversationStore,
} from "@/store/voice-conversation/index.ts";
import { stringWidth } from "@/terminal-runtime";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.ts";
import { StringViewProgress } from "@/ui/chrome/string-view-progress.ts";
import { StringViewVoicePanel, standaloneTalkRows } from "@/ui/chrome/string-view-voice-panel.ts";
import { type TalkPlacement, VOICE_TALK_ROWS, voiceTalkCard } from "@/ui/chrome/voice-talk.ts";

const TALL = 40;
const LONG_REPLY =
  "We are in a work folder that is a git repository without any commit so far. There are " +
  "three new items that are not tracked yet: a settings folder, a notes file and a readme.";

function card(width: number, terminalRows = TALL, placement: TalkPlacement = "alone"): string[] {
  return voiceTalkCard(voiceConversationStore.getState(), width, terminalRows, placement).map(
    stripAnsi,
  );
}

function startCall(): void {
  voiceConversationActions.begin("Claude");
  voiceConversationActions.update({ state: "listening" });
}

function startTurn(): void {
  generatorActiveRef.current = true;
  turnStartedAtRef.current = Date.now() - 2_000;
}

beforeEach(() => {
  voiceConversationActions.reset();
});

afterEach(() => {
  voiceConversationActions.reset();
  generatorActiveRef.current = false;
  turnStartedAtRef.current = null;
});

describe("a call's card", () => {
  it("takes no rows without a call, nor before anything is said", () => {
    expect(card(100)).toEqual([]);
    startCall();
    expect(card(100)).toEqual([]);
  });

  it("stands alone as a closed box: a titled rule, each line behind a bar, a closing rule", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "user", text: "Where are we?" });
    voiceConversationActions.finishLine({ speaker: "model", text: "In a work folder." });
    voiceConversationActions.setForming("user", "Yes please");
    expect(card(44)).toEqual([
      "  ╭─ Call ──────────── ctrl+t to hide ─────╮",
      "  ┃ you        Where are we?",
      "  ┃ otherside  In a work folder.",
      "  ┃ you        Yes please▌",
      "  ╰────────────────────────────────────────╯",
    ]);
  });

  it("hangs from the turn's gutter as a closed box with its lines set under the title", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "model", text: "Hello." });
    expect(card(44, TALL, "gutter")).toEqual([
      "  └─ Call ──────────── ctrl+t to hide ─────╮",
      "     ┃ otherside  Hello.",
      "     ╰─────────────────────────────────────╯",
    ]);
  });

  it("never passes its row limit or the width it is given, however much is said", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "user", text: "Where are we?" });
    voiceConversationActions.finishLine({ speaker: "model", text: LONG_REPLY });
    voiceConversationActions.setForming("user", "Read the");
    for (const placement of ["alone", "gutter"] as const) {
      for (const width of [140, 80, 40, 24, 12]) {
        const rows = card(width, TALL, placement);
        expect(rows.length).toBeLessThanOrEqual(VOICE_TALK_ROWS);
        for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      }
    }
  });

  it("keeps the end of a line longer than three rows under a row that marks what came before", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "model", text: LONG_REPLY });
    const rows = card(60);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toEndWith(" ctrl+o to expand · ctrl+t to hide ─────╮");
    expect(rows[1]).toBe("  ┃ …");
    expect(rows[2]).toStartWith("  ┃ otherside  ");
    expect(rows[4]).toEndWith("readme.");
    voiceConversationActions.setForming("user", "Read the");
    expect(card(60).at(-2)).toBe("  ┃ you        Read the▌");
  });

  it("counts the lines left out on the first row, under a header that names both keys", () => {
    startCall();
    for (let index = 1; index <= 9; index += 1) {
      voiceConversationActions.finishLine({
        speaker: index % 2 ? "user" : "model",
        text: `Line ${index}.`,
      });
    }
    const rows = card(60);
    expect(rows).toHaveLength(VOICE_TALK_ROWS);
    expect(rows[0]).toEndWith(" ctrl+o to expand · ctrl+t to hide ─────╮");
    expect(rows[1]).toBe("  ┃ … +3 earlier");
    expect(rows[2]).toBe("  ┃ otherside  Line 4.");
    expect(rows.at(-2)).toBe("  ┃ you        Line 9.");
    expect(rows.at(-1)).toStartWith("  ╰─");
  });

  it("reads only the visible tail of a long call and rewraps it after resize", () => {
    startCall();
    const lines = Array.from({ length: 500 }, (_, index) => ({
      speaker: "user" as const,
      text: `${LONG_REPLY} ${index}`,
    }));
    const view = voiceConversationStore.getState();
    const watched = new Proxy(lines, {
      get(target, key, receiver) {
        if (typeof key === "string" && Number(key) < lines.length - VOICE_TALK_ROWS) {
          throw new Error("The card read an off-screen line");
        }
        return Reflect.get(target, key, receiver);
      },
    });
    const rows = (width: number) =>
      voiceTalkCard({ ...view, lines: watched }, width, TALL, "alone");
    const wide = rows(100);
    expect(stripAnsi(wide[1] ?? "")).toContain("+498 earlier");
    expect(stripAnsi(wide.at(-2) ?? "")).toEndWith("499");
    expect(rows(48)).not.toEqual(wide);
    expect(rows(100)).toEqual(wide);
  });

  it("shows one cursor, on the line opened last, when both speakers have a line forming", () => {
    startCall();
    voiceConversationActions.setForming("model", "The requests are running");
    voiceConversationActions.setForming("user", "And the indicator");
    const rows = card(60);
    expect(rows[1]).toBe("  ┃ otherside  The requests are running");
    expect(rows[2]).toBe("  ┃ you        And the indicator▌");
  });

  it("drops the hint when the width has no room for it", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "model", text: "Hello." });
    expect(card(20)[0]).toBe("  ╭─ Call ─────────╮");
  });

  it("hides and comes back on the toggle, and gives rows up on a short terminal", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "user", text: "Where are we?" });
    voiceConversationActions.finishLine({ speaker: "model", text: "In a work folder." });
    voiceConversationActions.finishLine({ speaker: "user", text: "Read the readme." });
    voiceConversationActions.togglePanel();
    expect(card(40)).toEqual([]);
    voiceConversationActions.togglePanel();
    expect(card(40)).toHaveLength(5);
    expect(card(40, 18)).toHaveLength(5);
    expect(card(40, 10)).toEqual(["  ┃ you        Read the readme."]);
  });

  it("subtracts a forming replacement from earlierMark count and reserves cursor space only when forming", () => {
    startCall();
    for (let index = 1; index <= 9; index += 1) {
      voiceConversationActions.finishLine({
        speaker: index % 2 ? "user" : "model",
        text: `Line ${index}.`,
        turnId: `turn-${index}`,
      });
    }
    voiceConversationActions.setForming("user", "Line 9 extended.", "turn-9");
    const rows = card(60);
    expect(rows[1]).toBe("  ┃ … +3 earlier");
    expect(rows.at(-2)).toBe("  ┃ you        Line 9 extended.▌");
    expect(rows.filter((row) => row.includes("Line 9"))).toHaveLength(1);

    // A reopened cumulative utterance under a new turnId shows one "you" row while forming.
    voiceConversationActions.reset();
    startCall();
    voiceConversationActions.finishLine({
      speaker: "user",
      text: "Read the readme.",
      turnId: "user-1",
    });
    voiceConversationActions.setForming("user", "Read the readme and check tests", "user-2");
    const cumulativeRows = card(60);
    expect(cumulativeRows.filter((row) => row.includes("you"))).toHaveLength(1);
    expect(cumulativeRows.at(-2)).toBe("  ┃ you        Read the readme and check tests▌");

    // Non-forming line uses the full width without reserving a cursor cell.
    voiceConversationActions.reset();
    startCall();
    const exactFit = "a".repeat(29);
    voiceConversationActions.finishLine({ speaker: "user", text: exactFit });
    expect(card(44)[1]).toBe(`  ┃ you        ${exactFit}`);
  });

  it("trims cut wrapped lines from the left with ellipsis without cutting the end across widths 12 to 140", () => {
    startCall();
    const tailMarker = "ENDTOKEN";
    voiceConversationActions.finishLine({
      speaker: "model",
      text: `${LONG_REPLY} ${LONG_REPLY} ${tailMarker}`,
    });
    for (let width = 12; width <= 140; width += 8) {
      const rows = card(width);
      expect(rows.length).toBeLessThanOrEqual(VOICE_TALK_ROWS);
      for (const row of rows) expect(stringWidth(row)).toBeLessThanOrEqual(width);
      const bodyRows = rows.slice(1, -1);
      if (width >= 20) {
        expect(bodyRows.at(-1)).toEndWith(tailMarker);
      }
      if (bodyRows.some((row) => row.includes("… "))) {
        expect(bodyRows.at(-1)).toEndWith(tailMarker);
      }
    }
    const narrow = card(48);
    expect(narrow[2]).toContain("… ");
    expect(narrow.at(-2)).toEndWith(tailMarker);
  });

  it("drops blank paragraph rows before slicing so paragraphs stay tight and never falsely cut", () => {
    startCall();
    voiceConversationActions.finishLine({
      speaker: "model",
      text: "First paragraph.\n\nSecond paragraph.",
    });
    expect(card(60)).toEqual([
      "  ╭─ Call ───────── ctrl+o to expand · ctrl+t to hide ─────╮",
      "  ┃ otherside  First paragraph.",
      "  ┃            Second paragraph.",
      "  ╰────────────────────────────────────────────────────────╯",
    ]);

    // Three lines of words separated by blank rows must not mark cut or draw an ellipsis row.
    voiceConversationActions.reset();
    startCall();
    voiceConversationActions.finishLine({
      speaker: "model",
      text: "One.\n\nTwo.\n\nThree.",
    });
    const threeRows = card(60);
    expect(threeRows).toHaveLength(5);
    expect(threeRows.slice(1, -1)).toEqual([
      "  ┃ otherside  One.",
      "  ┃            Two.",
      "  ┃            Three.",
    ]);

    // A long two-paragraph reply keeps its last 3 rows of words without blank rows.
    voiceConversationActions.reset();
    startCall();
    voiceConversationActions.finishLine({
      speaker: "model",
      text: `${LONG_REPLY}\n\nFinal paragraph sentence.`,
    });
    const longTwoPara = card(60);
    expect(longTwoPara.slice(2, -1)).toHaveLength(3);
    expect(longTwoPara.slice(2, -1).every((row) => row.replace(/[┃\s]/g, "").length > 0)).toBe(
      true,
    );
    expect(longTwoPara.at(-2)).toEndWith("Final paragraph sentence.");
  });
});

describe("where a call's card is drawn", () => {
  const context = { requestRender() {}, pushFocus() {}, popFocus() {}, terminalRows: () => TALL };

  function progressRows(): string[] {
    const progress = new StringViewProgress();
    progress.mount(context);
    const rows = progress.render(60).map(stripAnsi);
    progress.unmount();
    return rows;
  }

  function panelRows(): string[] {
    return new StringViewVoicePanel().render(60).map(stripAnsi);
  }

  it("stands alone above the prompt while no turn is working", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "user", text: "Can you hear me?" });
    voiceConversationActions.finishLine({ speaker: "model", text: "Yes." });
    const rows = standaloneTalkRows(60, TALL).map(stripAnsi);
    expect(rows).toHaveLength(6);
    expect(rows[0]).toBe("");
    expect(rows[1]).toStartWith("  ╭─ Call ─");
    expect(rows.slice(2, 4)).toEqual(["  ┃ you        Can you hear me?", "  ┃ otherside  Yes."]);
    expect(rows[4]).toStartWith("  ╰─");
    expect(rows[5]).toBe("");
    expect(panelRows()).toHaveLength(6);
    expect(progressRows()).toEqual([]);
  });

  it("takes the tip's place under the spinner while a turn is working", () => {
    startCall();
    voiceConversationActions.finishLine({ speaker: "user", text: "Can you hear me?" });
    voiceConversationActions.finishLine({ speaker: "model", text: "Yes." });
    startTurn();
    const rows = progressRows();
    expect(rows[1]).toStartWith("  └─ Call ─");
    expect(rows.slice(2, 4)).toEqual([
      "     ┃ you        Can you hear me?",
      "     ┃ otherside  Yes.",
    ]);
    expect(rows[4]).toStartWith("     ╰─");
    expect(rows[5]).toBe("");
    expect(rows.join("\n")).not.toContain("Tip:");
    expect(panelRows()).toEqual([]);
  });

  it("leaves the tip under the spinner while the call has no talk to show", () => {
    startCall();
    startTurn();
    expect(progressRows().join("\n")).toContain("Tip:");
    voiceConversationActions.finishLine({ speaker: "model", text: "Yes." });
    voiceConversationActions.togglePanel();
    expect(progressRows().join("\n")).toContain("Tip:");
    expect(panelRows()).toEqual([]);
  });
});
