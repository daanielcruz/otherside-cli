import { afterEach, describe, expect, it } from "bun:test";
import { clear as clearTasks } from "@/engine/background/tasks/background.ts";
import { emitQueue } from "@/engine/queue/emit.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { SettledScrollbackArchive } from "@/ui/transcript/scrollback-archive.ts";
import { settledEntriesOf } from "@/ui/transcript/settled-boundary.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import {
  ACKNOWLEDGEMENT,
  ANSWERED_ALONE,
  ASKED_ALONE,
  exchangedAlone,
  exchangeRecords,
  failHelper,
  finishHelper,
  HELPER_TITLE,
  liveOutcomeTurn,
  liveRequestTurn,
  notificationOf,
  REASONING,
  REQUEST,
  RESULT_SAID,
  rendered,
  startHelper,
  stopHelper,
} from "./spoken-exchange-fixture.ts";

const WIDTH = 100;
const NARROW = 60;
const FOLD = "  └ Full answer (ctrl+o to expand)";

afterEach(() => {
  clearTasks();
  emitQueue._resetForTests();
});

function finishedExchange(): TranscriptEntry[] {
  const task = startHelper();
  return [...exchangedAlone(), ...liveRequestTurn(), ...liveOutcomeTurn(finishHelper(task))];
}

function typedTurn(): TranscriptEntry[] {
  return [
    { id: "u_typed", kind: "user", text: "list the files here" },
    { id: "th_typed", kind: "thinking", text: "A directory listing answers it." },
    { id: "t_typed", kind: "tool", title: "Bash", input: '{"command":"ls"}', text: "a.txt\nb.txt" },
    { id: "a_typed", kind: "assistant", text: "Two files: a.txt and b.txt." },
    { id: "done_typed", kind: "compact_done", text: "Floated for 2s", muted: true, endsTurn: true },
  ];
}

function count(rows: readonly string[], needle: string): number {
  return rows.filter((row) => row.includes(needle)).length;
}

describe("a spoken request in the transcript", () => {
  it("draws the request on a row of its own under the voice mark, with no prompt chevron", () => {
    const rows = rendered(liveRequestTurn(), WIDTH);

    expect(rows).toContain(`∿ ${REQUEST}`);
    expect(rows.some((row) => row.startsWith("❯"))).toBe(false);
  });

  it("draws what the user said to the voice alone as the same kind of row", () => {
    const projected = mapTranscriptEntries([...exchangedAlone(), ...liveRequestTurn()]);
    const userLines = projected.filter(
      (entry) => entry.kind === "spoken" && entry.speaker === "user",
    );

    expect(userLines.map((entry) => entry.kind === "spoken" && entry.said)).toEqual([
      ASKED_ALONE,
      REQUEST,
    ]);
    expect(rendered(exchangedAlone(), WIDTH)).toContain(`∿ ${ASKED_ALONE}`);
  });
});

describe("what is said to the user in a spoken conversation", () => {
  it("draws the session model's spoken words and the voice's own lines as one row kind, never as an assistant bullet", () => {
    const rows = rendered(finishedExchange(), WIDTH);
    const modelLines = mapTranscriptEntries(finishedExchange()).filter(
      (entry) => entry.kind === "spoken" && entry.speaker === "model" && entry.said.length > 0,
    );

    expect(rows).toContain(`∿ ${ACKNOWLEDGEMENT}`);
    expect(rows).toContain(`∿ ${ANSWERED_ALONE}`);
    expect(rows).toContain(`∿ ${RESULT_SAID}`);
    expect(modelLines).toHaveLength(3);
    expect(rows.some((row) => row.startsWith("⏺") || row.startsWith("●"))).toBe(false);
  });

  it("folds the written part of an answer under its spoken line, and opens it in the expanded views", () => {
    const compact = rendered(finishedExchange(), WIDTH);
    const said = compact.indexOf(`∿ ${RESULT_SAID}`);
    const detailed = rendered(finishedExchange(), WIDTH, "detailed");

    expect(compact[said + 1]).toBe(FOLD);
    expect(count(compact, "Details:")).toBe(0);
    expect(count(compact, FOLD.trim())).toBe(1);
    expect(detailed).toContain("  Details:");
    expect(detailed).toContain("  - changed: today");
    expect(count(detailed, "Full answer")).toBe(0);
  });

  it("draws a one-line answer with nothing folded under it", () => {
    const rows = rendered(liveRequestTurn(), WIDTH);
    const said = rows.indexOf(`∿ ${ACKNOWLEDGEMENT}`);

    expect(rows[said + 1]).not.toBe(FOLD);
    expect(count(rows, "Full answer")).toBe(0);
  });
});

describe("a helper a spoken request started", () => {
  it("is one row with its title and state, and no call row, launch line or completion row", () => {
    startHelper();
    const rows = rendered(liveRequestTurn(), WIDTH);

    expect(rows.filter((row) => row.includes(HELPER_TITLE))).toEqual([
      `  ○ ${HELPER_TITLE} · running`,
    ]);
    expect(count(rows, "Explore(")).toBe(0);
    expect(count(rows, "Backgrounded agent")).toBe(0);
  });

  it("changes that one row in place once it is done, adding no row of its own", () => {
    const task = startHelper();
    const running = rendered(liveRequestTurn(), WIDTH);
    const after = rendered([...liveRequestTurn(), ...liveOutcomeTurn(finishHelper(task))], WIDTH);
    const row = running.indexOf(`  ○ ${HELPER_TITLE} · running`);

    expect(after[row]).toBe(`  ✓ ${HELPER_TITLE} · done`);
    expect(after.filter((line) => line.includes(HELPER_TITLE))).toHaveLength(1);
    expect(count(after, "finished")).toBe(0);
  });

  it("says when it failed or was stopped", () => {
    const failing = startHelper();
    const failed = rendered([...liveRequestTurn(), ...liveOutcomeTurn(failHelper(failing))], WIDTH);
    clearTasks();
    const stopping = startHelper();
    const stopped = rendered(
      [...liveRequestTurn(), ...liveOutcomeTurn(stopHelper(stopping))],
      WIDTH,
    );

    expect(failed).toContain(`  ✘ ${HELPER_TITLE} · failed`);
    expect(stopped).toContain(`  ⊘ ${HELPER_TITLE} · stopped`);
  });

  it("joins the document at launch, and its outcome rewrites settled history once", () => {
    const task = startHelper();
    const archive = new SettledScrollbackArchive();
    const settle = (entries: readonly TranscriptEntry[]) => {
      archive.setSettled(settledEntriesOf(mapTranscriptEntries(entries)));
      return archive.takeBatch(WIDTH, "compact").mode;
    };
    const request = liveRequestTurn();
    const outcome = liveOutcomeTurn(finishHelper(task));

    expect(settle(request)).toBe("reflow");
    expect(settle([...request, ...exchangedAlone()])).toBe("add");
    expect(settle([...request, ...exchangedAlone(), ...outcome])).toBe("reflow");
    expect(settle([...request, ...exchangedAlone(), ...outcome, ...exchangedAlone()])).toBe("add");
  });
});

describe("the detail of a spoken turn", () => {
  it("keeps reasoning, calls and the turn line out of the compact view", () => {
    const rows = rendered(finishedExchange(), WIDTH);

    expect(count(rows, "∴")).toBe(0);
    expect(count(rows, REASONING)).toBe(0);
    expect(count(rows, "Explore(")).toBe(0);
    expect(count(rows, "Floated")).toBe(0);
  });

  it("shows reasoning, the call, its completion and the turn lines in the expanded views", () => {
    for (const presentation of ["detailed", "verbose"] as const) {
      const rows = rendered(finishedExchange(), WIDTH, presentation);

      expect(rows).toContain(`∴ ${REASONING}`);
      expect(rows).toContain(`${Glyph.bullet} Explore(${HELPER_TITLE})`);
      expect(count(rows, `Agent "${HELPER_TITLE}" finished`)).toBe(1);
      expect(count(rows, "Floated for")).toBe(2);
      expect(count(rows, `· running`) + count(rows, `· done`)).toBe(0);
    }
  });

  it("keeps every entry of the session in the projected document", () => {
    const entries = finishedExchange();
    const projected = mapTranscriptEntries(entries);
    const hidden = projected.filter((entry) => entry.shownIn === "expanded");

    expect(hidden.map((entry) => entry.kind)).toEqual([
      "thinking",
      "tool",
      "compact_done",
      "task_notice",
      "thinking",
      "compact_done",
    ]);
    expect(projected.filter((entry) => entry.shownIn === "compact")).toHaveLength(1);
  });
});

describe("a resumed spoken request", () => {
  it("stays an ordinary user prompt row with its tool and answer rows on resume", () => {
    const task = startHelper();
    finishHelper(task);
    const resumed = sessionRecordsToTranscript(exchangeRecords(notificationOf(task.id)));

    expect(resumed.find((entry) => entry.kind === "user")?.spokenBy).toBeUndefined();
    expect(resumed.filter((entry) => entry.endsTurn === true)).toHaveLength(2);
    expect(resumed.find((entry) => entry.kind === "task_notice")?.text).toContain(
      '"toolUseId":"call_helper"',
    );
    for (const width of [WIDTH, NARROW]) {
      const rows = rendered(resumed, width);
      expect(rows.some((row) => row.startsWith("❯ "))).toBe(true);
      expect(rows.join(" ").replace(/\s+/g, " ")).toContain(REQUEST);
      expect(rows.some((row) => row.includes(`Explore(${HELPER_TITLE})`))).toBe(true);
      expect(rows.some((row) => row.includes(RESULT_SAID))).toBe(true);
    }
  });
});

describe("turns that were not spoken", () => {
  it("a prompt typed during the call reads exactly as it does outside one", () => {
    const typed = rendered(typedTurn(), WIDTH);
    const duringCall = rendered([...exchangedAlone(), ...liveRequestTurn(), ...typedTurn()], WIDTH);

    expect(duringCall.slice(-typed.length)).toEqual(typed);
    expect(typed[1]?.startsWith("❯ list the files here")).toBe(true);
    expect(count(typed, "∴")).toBe(1);
    expect(count(typed, "Floated")).toBe(1);
  });

  it("a session with no spoken conversation projects as it always did", () => {
    const projected = mapTranscriptEntries(typedTurn());

    expect(projected.map((entry) => entry.kind)).toEqual([
      "user",
      "thinking",
      "tool",
      "assistant",
      "compact_done",
    ]);
    expect(projected.some((entry) => entry.shownIn !== undefined)).toBe(false);
  });

  it("a helper's outcome a typed turn takes in reads with that turn", () => {
    const task = startHelper();
    const [notice] = liveOutcomeTurn(finishHelper(task));
    if (notice === undefined) throw new Error("no notice");
    const [typedPrompt, ...typedRest] = typedTurn();
    if (typedPrompt === undefined) throw new Error("no prompt");
    const rows = rendered([...liveRequestTurn(), typedPrompt, notice, ...typedRest], WIDTH);

    expect(count(rows, `Agent "${HELPER_TITLE}" finished`)).toBe(1);
    expect(rows).toContain(`${Glyph.bullet} Two files: a.txt and b.txt.`);
    expect(rows).toContain(`  ✓ ${HELPER_TITLE} · done`);
  });

  it("once the call ends, a helper's outcome reads as any other", () => {
    const task = startHelper();
    const ended: TranscriptEntry = {
      id: "voice_end_transcript",
      kind: "voice_chat",
      text: "",
    };
    const rows = rendered(
      [...liveRequestTurn(), ended, ...liveOutcomeTurn(finishHelper(task))],
      WIDTH,
    );

    expect(count(rows, `Agent "${HELPER_TITLE}" finished`)).toBe(1);
    expect(rows).toContain(`${Glyph.bullet} ${RESULT_SAID}`);
  });
});
