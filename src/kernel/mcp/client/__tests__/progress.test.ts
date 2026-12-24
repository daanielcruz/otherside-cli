import { describe, expect, test } from "bun:test";
import { progressReport, turnCallOptions } from "@/kernel/mcp/client/progress.ts";
import type { ToolProgress } from "@/kernel/std/types/events.ts";

describe("a running tool call's progress, as the turn shows it", () => {
  test("a report with a total shows the server's words and the percentage on one line", () => {
    expect(progressReport({ progress: 1, total: 4, message: "Transcribing" })).toEqual({
      kind: "text",
      text: "Transcribing (25%)",
      meter: { message: "Transcribing", ratio: 0.25 },
    });
  });

  test("a report with a total and no words shows the percentage alone", () => {
    expect(progressReport({ progress: 9, total: 4 })).toEqual({
      kind: "text",
      text: "100%",
      meter: { message: "", ratio: 1 },
    });
  });

  test("a report without a total shows the server's words, or how far it got", () => {
    expect(progressReport({ progress: 3, message: "Fetching captions" })).toEqual({
      kind: "text",
      text: "Fetching captions",
    });
    expect(progressReport({ progress: 3 })).toEqual({ kind: "text", text: "Processing… 3" });
  });

  test("the server's words cannot steer the terminal", () => {
    expect(progressReport({ progress: 1, message: "\u001b[2Jhalf\rway\u0007" })).toEqual({
      kind: "text",
      text: "half way",
    });
  });

  test("each report reaches the turn's live output", () => {
    const shown: ToolProgress[] = [];
    const options = turnCallOptions({ progressSink: (progress) => shown.push(progress) });
    options.onProgress?.({ progress: 2, total: 4, message: "Transcribing" });
    expect(shown).toEqual([
      { kind: "text", text: "Transcribing (50%)", meter: { message: "Transcribing", ratio: 0.5 } },
    ]);
  });

  test("a turn without live output hears no reports and keeps its signal", () => {
    const turn = new AbortController();
    expect(turnCallOptions({ signal: turn.signal })).toEqual({ signal: turn.signal });
  });
});
