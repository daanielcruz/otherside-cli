import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { Buffer } from "node:buffer";
import * as fs from "node:fs";
import chalk from "chalk";
import { nowIso } from "@/engine/session/record/index.ts";
import type { TranscriptWrite } from "@/engine/session/record/types.ts";
import type { ForkEvent } from "@/kernel/std/types/events.ts";
import { transcriptActions } from "@/store/transcript/index.ts";
import { transcriptLiveActions } from "@/store/transcript/live.ts";
import type { StringComponent } from "@/terminal-runtime/string-view/component.ts";
import { openStringView } from "@/terminal-runtime/string-view/host/string-view-host.ts";
import { ERASE_SCROLLBACK } from "@/terminal-runtime/terminal/control-sequences.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { createForkEventRouter } from "@/ui/app/dispatch/fork-event-router.ts";
import { Glyph } from "@/ui/theme/theme.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { StringViewTranscript } from "@/ui/transcript/string-view-transcript.ts";

const WIDTH = 80;
const FORK_ID = "dream_fork";
const originalColorLevel = chalk.level;

class FakeOutput {
  columns = WIDTH;
  rows = 24;
  isTTY = true;
  written = "";

  write(bytes: string): boolean {
    this.written += bytes;
    return true;
  }

  on(): this {
    return this;
  }

  off(): this {
    return this;
  }
}

class FakeInput {
  isTTY = false;
  on(): this {
    return this;
  }
  off(): this {
    return this;
  }
}

function writeTranscript(value: TranscriptWrite): void {
  if (typeof value === "function") transcriptActions.update(value);
  else transcriptActions.replace(value);
}

/** The same router a slash-command skill fork reports through. */
function forkRouter(): (event: ForkEvent) => void {
  return createForkEventRouter({
    setTranscript: writeTranscript,
    forkToCallIdRef: { current: new Map() },
    agentModelByCallIdRef: { current: new Map() },
    setAgentNested: () => {},
    recordProviderUsage: () => {},
    broker: { read: () => ({ provider: "deepseek", model: "deepseek-flash" }) },
  }).routeForkEvent;
}

function seedHistoryTallerThanTheScreen(): void {
  transcriptActions.replace([
    ...Array.from({ length: 40 }, (_, index) => ({
      id: `a_${index}`,
      kind: "assistant" as const,
      text: `history ${index}`,
    })),
    { id: "u_dream", kind: "user" as const, text: "/dream" },
  ]);
}

/** One round of a running dream: some prose, then a tool that runs and finishes. */
function dreamRound(route: (event: ForkEvent) => void, round: number): void {
  route({ kind: "fork_text_delta", forkId: FORK_ID, text: `Phase ${round}: reviewing memories ` });
  route({
    kind: "fork_tool_dispatch_start",
    forkId: FORK_ID,
    toolCallId: `call_${round}`,
    toolName: "Bash",
    input: { command: `echo step ${round}` },
  });
  route({
    kind: "fork_tool_dispatch_complete",
    forkId: FORK_ID,
    toolCallId: `call_${round}`,
    toolName: "Bash",
    content: `step ${round}`,
    isError: false,
  });
}

const SUMMARY = "Dream complete: consolidated 2 memories, pruned 0.";

/** A reply that is only prose, its text arriving as the fork streams it. */
function proseReply(route: (event: ForkEvent) => void, text: string): void {
  route({ kind: "fork_text_delta", forkId: FORK_ID, text, startsReply: true });
}

function startDream(route: (event: ForkEvent) => void): void {
  route({
    kind: "fork_start",
    forkId: FORK_ID,
    name: "dream",
    provider: "deepseek",
    model: "deepseek-flash",
  });
}

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function waitUntil(ready: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (ready()) return;
    await Bun.sleep(5);
  }
  throw new Error("condition never became true");
}

beforeAll(() => {
  chalk.level = 3;
});

beforeEach(() => {
  transcriptActions.clear();
  transcriptLiveActions.reset();
});

afterEach(() => {
  (fs.writeSync as unknown as { mockRestore?: () => void }).mockRestore?.();
  transcriptActions.clear();
  transcriptLiveActions.reset();
});

afterAll(() => {
  chalk.level = originalColorLevel;
});

describe("a slash-command skill fork's row", () => {
  /**
   * The row restates its progress on every fork event. Held in the document, each event
   * rewrote settled history and the archive answered with a reflow — a destructive
   * repaint that wipes scrollback and yanks a reader who scrolled up back to the bottom.
   */
  it("stays live while the fork runs and joins the document once when it completes", () => {
    const transcript = new StringViewTranscript();
    transcript.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
    try {
      seedHistoryTallerThanTheScreen();
      transcript.snapshotScrollback(WIDTH);
      const route = forkRouter();

      startDream(route);
      expect(transcript.takeScrollbackBatch(WIDTH)).toEqual({ mode: "idle" });
      for (let round = 1; round <= 6; round++) {
        dreamRound(route, round);
        expect(transcript.takeScrollbackBatch(WIDTH)).toEqual({ mode: "idle" });
      }
      expect(stripAnsi(transcript.renderLive(WIDTH).join("\n"))).toContain("Phase 6");

      route({ kind: "fork_complete", forkId: FORK_ID, output: "Dream complete.", isError: false });
      const settled = transcript.takeScrollbackBatch(WIDTH);
      expect(settled.mode).toBe("add");
      const rows = settled.mode === "add" ? stripAnsi(settled.rows.join("\n")) : "";
      expect(count(rows, "Bash(echo step 6)")).toBe(1);
      expect(rows).toContain("Dream complete.");
      expect(stripAnsi(transcript.renderLive(WIDTH).join("\n"))).not.toContain("Dream complete.");
    } finally {
      transcript.unmount();
    }
  });

  it("never erases the terminal's scrollback while the fork reports progress", async () => {
    spyOn(fs, "writeSync").mockImplementation(((_fd: number, data: string) =>
      Buffer.byteLength(data)) as typeof fs.writeSync);
    seedHistoryTallerThanTheScreen();
    const transcript = new StringViewTranscript();
    const root: StringComponent = {
      render: (width) => transcript.renderLive(width),
      takeScrollbackBatch: (width) => transcript.takeScrollbackBatch(width),
      snapshotScrollback: (width) => transcript.snapshotScrollback(width),
      mount: (ctx) => transcript.mount(ctx),
      unmount: () => transcript.unmount(),
    };
    const output = new FakeOutput();
    const controller = openStringView(root, {
      stdin: new FakeInput() as unknown as NodeJS.ReadStream,
      stdout: output as unknown as NodeJS.WriteStream,
    });
    try {
      await waitUntil(() => output.written.includes("history 39"));
      output.written = "";
      const route = forkRouter();
      startDream(route);
      for (let round = 1; round <= 6; round++) {
        dreamRound(route, round);
        await waitUntil(() => output.written.includes(`Phase ${round}`));
      }
      expect(count(output.written, ERASE_SCROLLBACK)).toBe(0);

      route({ kind: "fork_complete", forkId: FORK_ID, output: "Dream complete.", isError: false });
      await waitUntil(() => output.written.includes("Dream complete."));
      expect(count(output.written, ERASE_SCROLLBACK)).toBe(0);
    } finally {
      controller.close();
      await controller.finished();
    }
  });
});

describe("a slash-command skill fork's summary", () => {
  /**
   * A closing reply too short to stand on its own is asked for again, and the fork can
   * answer with the same words. Both replies stream into the row before the completion
   * hands the last one over as the summary.
   */
  function runDreamToItsSummary(route: (event: ForkEvent) => void): void {
    startDream(route);
    for (let round = 1; round <= 3; round++) dreamRound(route, round);
    proseReply(route, SUMMARY);
    proseReply(route, SUMMARY);
  }

  it("shows once when the fork completes", () => {
    const transcript = new StringViewTranscript();
    transcript.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
    try {
      seedHistoryTallerThanTheScreen();
      transcript.snapshotScrollback(WIDTH);
      const route = forkRouter();

      runDreamToItsSummary(route);
      route({ kind: "fork_complete", forkId: FORK_ID, output: SUMMARY, isError: false });

      const settled = transcript.takeScrollbackBatch(WIDTH);
      expect(settled.mode).toBe("add");
      const rows = settled.mode === "add" ? stripAnsi(settled.rows.join("\n")) : "";
      expect(count(rows, SUMMARY)).toBe(1);
      expect(count(rows, "Bash(echo step 3)")).toBe(1);
    } finally {
      transcript.unmount();
    }
  });

  it("leaves nothing behind in the row of a fork that only answered", () => {
    const transcript = new StringViewTranscript();
    transcript.mount({
      requestRender: () => {},
      pushFocus: () => {},
      popFocus: () => {},
    });
    try {
      transcriptActions.replace([{ id: "u_dream", kind: "user", text: "/dream" }]);
      const route = forkRouter();

      startDream(route);
      proseReply(route, SUMMARY);
      route({
        kind: "fork_complete",
        forkId: FORK_ID,
        output: SUMMARY,
        isError: false,
      });

      const rows = transcript.render(WIDTH).map((row) => stripAnsi(row).trimEnd());
      expect(rows).toEqual(["", "❯ /dream", "", `${Glyph.bullet} ${SUMMARY}`]);
    } finally {
      transcript.unmount();
    }
  });

  it("keeps each reply of a cancelled fork on its own line", () => {
    const transcript = new StringViewTranscript();
    transcript.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
    try {
      seedHistoryTallerThanTheScreen();
      transcript.snapshotScrollback(WIDTH);
      const route = forkRouter();

      startDream(route);
      dreamRound(route, 1);
      proseReply(route, SUMMARY);
      proseReply(route, "Dream complete: consolidated");
      // What the runner reports for a fork it cancelled before the fork reported back.
      route({ kind: "fork_complete", forkId: FORK_ID, output: "", isError: false });

      const settled = transcript.takeScrollbackBatch(WIDTH);
      const rows = settled.mode === "add" ? stripAnsi(settled.rows.join("\n")) : "";
      expect(rows).not.toContain(`${SUMMARY}Dream`);
      expect(count(rows, SUMMARY)).toBe(1);
    } finally {
      transcript.unmount();
    }
  });

  it("shows once in a resumed session, in the shape the live row ended with", () => {
    const transcript = new StringViewTranscript();
    transcript.mount({ requestRender: () => {}, pushFocus: () => {}, popFocus: () => {} });
    try {
      transcriptActions.replace([{ id: "u_dream", kind: "user", text: "/dream" }]);
      const route = forkRouter();
      runDreamToItsSummary(route);
      route({ kind: "fork_complete", forkId: FORK_ID, output: SUMMARY, isError: false });
      const liveSummaryRows = stripAnsi(transcript.render(WIDTH).join("\n"))
        .split("\n")
        .filter((row) => row.includes(SUMMARY));

      // What the runner persists for a completed fork: the typed line and the fork's answer.
      transcriptActions.replace(
        sessionRecordsToTranscript([
          { type: "user_message", ts: nowIso(), content: "/dream" },
          { type: "assistant_message", ts: nowIso(), content: SUMMARY },
        ]),
      );
      const resumedSummaryRows = stripAnsi(transcript.render(WIDTH).join("\n"))
        .split("\n")
        .filter((row) => row.includes(SUMMARY));

      expect(resumedSummaryRows).toHaveLength(1);
      expect(resumedSummaryRows).toEqual(liveSummaryRows);
    } finally {
      transcript.unmount();
    }
  });
});
