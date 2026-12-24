import { beforeAll, describe, expect, it } from "bun:test";
import {
  INTERRUPTED_FEEDBACK,
  TOOL_INTERRUPT_MESSAGE,
} from "@/engine/queue/runtime/interruption-text.ts";
import type { SessionRecord } from "@/engine/session/index.ts";
import type { TranscriptEntry } from "@/engine/session/record/types.ts";
import { registerAllBuiltins } from "@/engine/tools/register-builtins.ts";
import type { ToolResultMeta } from "@/kernel/std/types/message.ts";
import { stripAnsi } from "@/terminal-runtime/text/presentation-sequences.js";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";
import { mapTranscriptEntries } from "@/ui/transcript/string-view-store.ts";
import { formatToolLines } from "@/ui/transcript/string-view-tool.ts";
import { renderSettledEntries } from "@/ui/transcript/string-view-transcript.ts";
import { buildToolEntryData } from "@/ui/transcript/tool-entry-data.ts";

const TS = "2026-01-01T00:00:00.000Z";
const COMMAND = "python3 - <<'EOF'\nprint(open('<transcript>.jsonl').read())\nEOF";
/** What a command reading a transcript prints: lines that quote an earlier stop. */
const QUOTING_OUTPUT = [
  "---- 101 user <earlier question>",
  "---- 102 user [Request interrupted by user]",
  "",
  "---- 103 user <next question>",
].join("\n");
const COMPLETED_META: ToolResultMeta = {
  kind: "bash",
  status: "completed",
  exit_code: 0,
  stdout: QUOTING_OUTPUT,
  stderr: "",
};

beforeAll(() => {
  registerAllBuiltins();
});

function settledRow(entry: Omit<TranscriptEntry, "id" | "kind" | "title" | "input">): string[] {
  const data = buildToolEntryData({
    id: "r_call",
    kind: "tool",
    title: "Bash",
    input: JSON.stringify({ command: COMMAND }),
    ...entry,
  });
  if (!data) throw new Error("the row was not built");
  return formatToolLines(data, 100).map((line) => stripAnsi(line).trimEnd());
}

function resumedRows(result: string, isError: boolean, meta?: ToolResultMeta): string[] {
  const records: SessionRecord[] = [
    { type: "tool_call", ts: TS, call_id: "call", tool_name: "Bash", args: { command: COMMAND } },
    {
      type: "tool_result",
      ts: TS,
      call_id: "call",
      result,
      is_error: isError,
      ...(meta ? { meta } : {}),
    },
  ];
  return renderSettledEntries(
    100,
    mapTranscriptEntries(sessionRecordsToTranscript(records)),
    "compact",
  ).map((line) => stripAnsi(line).trimEnd());
}

describe("the row of a call whose output quotes an interruption", () => {
  it("shows what the completed call printed, not a stop", () => {
    const rows = settledRow({ text: QUOTING_OUTPUT, isError: false, resultMeta: COMPLETED_META });

    expect(rows.join("\n")).not.toContain(INTERRUPTED_FEEDBACK);
    expect(rows.join("\n")).toContain("<earlier question>");
  });

  it("shows the same output after a resume", () => {
    const rows = resumedRows(QUOTING_OUTPUT, false, COMPLETED_META);

    expect(rows.join("\n")).not.toContain(INTERRUPTED_FEEDBACK);
    expect(rows.join("\n")).toContain("<earlier question>");
  });
});

describe("the row of a call the user stopped", () => {
  it("reads as interrupted live", () => {
    const rows = settledRow({ text: TOOL_INTERRUPT_MESSAGE, isError: true });

    expect(rows.join("\n")).toContain(INTERRUPTED_FEEDBACK);
  });

  it("reads as interrupted after a resume, whether it settled or never answered", () => {
    expect(resumedRows(TOOL_INTERRUPT_MESSAGE, true).join("\n")).toContain(INTERRUPTED_FEEDBACK);
    const unanswered = renderSettledEntries(
      100,
      mapTranscriptEntries(
        sessionRecordsToTranscript([
          {
            type: "tool_call",
            ts: TS,
            call_id: "c",
            tool_name: "Bash",
            args: { command: COMMAND },
          },
        ]),
      ),
      "compact",
    ).map((line) => stripAnsi(line));
    expect(unanswered.join("\n")).toContain(INTERRUPTED_FEEDBACK);
  });

  it("keeps a completed call that returned the marker text as its output", () => {
    const rows = settledRow({ text: TOOL_INTERRUPT_MESSAGE, isError: false });

    expect(rows.join("\n")).not.toContain(INTERRUPTED_FEEDBACK);
  });
});
