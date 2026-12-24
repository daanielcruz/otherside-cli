import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { restoreReadStateFromRecords } from "@/engine/session/read-state-restore.ts";
import type { SessionRecord } from "@/engine/session/record/index.ts";
import {
  FILE_UNCHANGED_STUB,
  PARTIAL_VIEW_MARKER,
  Read,
} from "@/engine/tools/builtins/read/read.ts";
import {
  clearReadStateForScope,
  coversWholeFile,
  MAIN_SCOPE,
  readSetContains,
  readState,
  recordFileView,
} from "@/engine/tools/builtins/read/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";
import type { RequestContext } from "@/kernel/std/types/request.ts";

const READ_AT = "2026-09-20T12:00:00.000Z";

function call(id: string, tool: string, args: Record<string, unknown>): SessionRecord {
  return { type: "tool_call", ts: READ_AT, tool_name: tool, args, call_id: id };
}

function result(id: string, text: string, isError = false): SessionRecord {
  return { type: "tool_result", ts: READ_AT, call_id: id, result: text, is_error: isError };
}

function readInMainScope(input: Record<string, unknown>) {
  const ctx = { provider: "anthropic", model: "claude-opus-5-5", sessionId: "resume" };
  return Read.run({ id: "after-resume", name: "Read", input }, ctx as RequestContext);
}

// A file last modified when the restored Read ran, so a repeat may be answered from it.
function writeUnchangedSinceRead(path: string, content: string): void {
  writeFileSync(path, content);
  utimesSync(path, new Date(READ_AT), new Date(READ_AT));
}

describe("restoreReadStateFromRecords", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "otherside-read-restore-"));
    clearReadStateForScope(MAIN_SCOPE);
  });

  afterEach(() => {
    clearReadStateForScope(MAIN_SCOPE);
    removeScratch(dir);
  });

  it("restores a whole-file Read as the text the model saw", () => {
    const file = join(dir, "a.ts");
    writeFileSync(file, "const a = 1;\nconst b = 2;");
    restoreReadStateFromRecords([
      call("r1", "Read", { file_path: file }),
      result("r1", "1\tconst a = 1;\n2\tconst b = 2;"),
    ]);

    expect(readState(MAIN_SCOPE, file)).toEqual({
      content: "const a = 1;\nconst b = 2;",
      timestamp: Date.parse(READ_AT),
      startLine: 1,
    });
  });

  it("restores Write content and the current disk view after an Edit", () => {
    const written = join(dir, "w.ts");
    const edited = join(dir, "e.ts");
    writeFileSync(edited, "after edit");
    utimesSync(edited, new Date(READ_AT), new Date(READ_AT));
    restoreReadStateFromRecords([
      call("w1", "Write", { file_path: written, content: "written" }),
      result("w1", "ok"),
      call("e1", "Edit", { file_path: edited, old_string: "a", new_string: "b" }),
      result("e1", "ok"),
    ]);

    expect(readState(MAIN_SCOPE, written)?.content).toBe("written");
    expect(readState(MAIN_SCOPE, edited)).toEqual({
      content: "after edit",
      timestamp: Date.parse(READ_AT),
    });
  });

  it("does not count an edited file something else changed after the edit", () => {
    const edited = join(dir, "e.ts");
    writeFileSync(edited, "changed later");
    restoreReadStateFromRecords([
      call("e1", "Edit", { file_path: edited, old_string: "a", new_string: "b" }),
      result("e1", "ok"),
    ]);

    expect(readSetContains(MAIN_SCOPE, edited)).toBe(false);
  });

  it("drops the views the records do not show, and those from before a compaction", () => {
    const other = join(dir, "other.ts");
    const summarized = join(dir, "summarized.ts");
    const kept = join(dir, "kept.ts");
    recordFileView(MAIN_SCOPE, other, { content: "another conversation" });
    restoreReadStateFromRecords([
      call("r1", "Read", { file_path: summarized }),
      result("r1", "1\told"),
      { type: "compaction_mark", ts: READ_AT, summary_ref: "summary", trigger: "manual" },
      call("r2", "Read", { file_path: kept }),
      result("r2", "1\tnew"),
    ]);

    expect(readSetContains(MAIN_SCOPE, other)).toBe(false);
    expect(readSetContains(MAIN_SCOPE, summarized)).toBe(false);
    expect(readSetContains(MAIN_SCOPE, kept)).toBe(true);
  });

  it("skips failed calls and unchanged-file stubs", () => {
    const failed = join(dir, "f.ts");
    const stub = join(dir, "s.ts");
    restoreReadStateFromRecords([
      call("f1", "Read", { file_path: failed }),
      result("f1", "File does not exist.", true),
      call("s1", "Read", { file_path: stub }),
      result("s1", FILE_UNCHANGED_STUB),
    ]);

    expect(readSetContains(MAIN_SCOPE, failed)).toBe(false);
    expect(readSetContains(MAIN_SCOPE, stub)).toBe(false);
  });

  it("restores a ranged Read as the range it showed", () => {
    const partial = join(dir, "p.ts");
    restoreReadStateFromRecords([
      call("p1", "Read", { file_path: partial, offset: 10, limit: 5 }),
      result("p1", "10\tline"),
    ]);

    expect(readState(MAIN_SCOPE, partial)).toEqual({
      content: "line",
      timestamp: Date.parse(READ_AT),
      startLine: 10,
      limit: 5,
    });
  });

  it("answers a repeat of a restored ranged Read with the unchanged stub", async () => {
    const ranged = join(dir, "ranged.ts");
    writeUnchangedSinceRead(ranged, "a\nb\nc\nd\n");
    restoreReadStateFromRecords([
      call("r1", "Read", { file_path: ranged, offset: 2, limit: 2 }),
      result("r1", "2\tb\n3\tc"),
    ]);
    const repeat = await readInMainScope({ file_path: ranged, offset: 2, limit: 2 });

    expect(repeat.content).toBe(FILE_UNCHANGED_STUB);
  });

  it("restores a Read that began past its offset from the first line it showed", () => {
    const shifted = join(dir, "shifted.ts");
    restoreReadStateFromRecords([
      call("s1", "Read", { file_path: shifted, offset: 10, limit: 5 }),
      result("s1", "11\tline"),
    ]);

    expect(readState(MAIN_SCOPE, shifted)).toMatchObject({ startLine: 11, limit: 5 });
  });

  it("reads the line before a restored Read that began past its offset", async () => {
    const shifted = join(dir, "shifted-repeat.ts");
    writeUnchangedSinceRead(shifted, "a\nb\nc\nd\n");
    restoreReadStateFromRecords([
      call("s1", "Read", { file_path: shifted, offset: 2, limit: 2 }),
      result("s1", "3\tc\n4\td"),
    ]);
    const repeat = await readInMainScope({ file_path: shifted, offset: 2, limit: 2 });

    expect(repeat.content).toBe("2\tb\n3\tc");
  });

  it("does not restore a Read that began at line 2 as covering the whole file", () => {
    const fromSecond = join(dir, "second.ts");
    restoreReadStateFromRecords([
      call("t1", "Read", { file_path: fromSecond, offset: 1 }),
      result("t1", "2\tb\n3\tc"),
    ]);
    const restored = readState(MAIN_SCOPE, fromSecond);

    expect(restored).toMatchObject({ startLine: 2 });
    expect(restored !== undefined && coversWholeFile(restored)).toBe(false);
  });

  it("restores a Read without a limit as the whole file it showed", async () => {
    const whole = join(dir, "whole.ts");
    writeUnchangedSinceRead(whole, "a\nb\n");
    restoreReadStateFromRecords([
      call("w1", "Read", { file_path: whole }),
      result("w1", "1\ta\n2\tb"),
    ]);
    const repeat = await readInMainScope({ file_path: whole });

    expect(repeat.content).toBe(FILE_UNCHANGED_STUB);
  });

  it("does not take a saved Read that stopped at 2000 lines for the whole file", async () => {
    const long = join(dir, "stopped.ts");
    const lines = Array.from({ length: 2500 }, (_, index) => `line ${index + 1}`);
    writeUnchangedSinceRead(long, `${lines.join("\n")}\n`);
    restoreReadStateFromRecords([
      call("l1", "Read", { file_path: long }),
      result(
        "l1",
        lines
          .slice(0, 2000)
          .map((line, index) => `${index + 1}\t${line}`)
          .join("\n"),
      ),
    ]);
    const restored = readState(MAIN_SCOPE, long);
    const repeat = await readInMainScope({ file_path: long });

    expect(restored !== undefined && coversWholeFile(restored)).toBe(false);
    expect(String(repeat.content)).toEndWith("2500\tline 2500");
  });

  it("restores a Read cut short at the token limit as cut short", () => {
    const cut = join(dir, "cut.ts");
    restoreReadStateFromRecords([
      call("c1", "Read", { file_path: cut }),
      result(
        "c1",
        `<system-reminder>${PARTIAL_VIEW_MARKER}${cut}: showing lines 1-1 of 9.]</system-reminder>\n\n1\tfirst`,
      ),
    ]);

    expect(readState(MAIN_SCOPE, cut)).toMatchObject({ content: "first", partialView: true });
  });

  it("restores a Read of an empty file", () => {
    const empty = join(dir, "empty.ts");
    restoreReadStateFromRecords([
      call("e1", "Read", { file_path: empty }),
      result(
        "e1",
        "<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>",
      ),
    ]);

    expect(readState(MAIN_SCOPE, empty)?.content).toBe("");
  });

  it("restores a notebook Read as the whole notebook, whatever range it named", () => {
    const notebook = join(dir, "book.ipynb");
    restoreReadStateFromRecords([
      call("n1", "Read", { file_path: notebook, offset: 4, limit: 2 }),
      result("n1", '<cell id="a">print(1)</cell id="a">'),
    ]);

    const restored = readState(MAIN_SCOPE, notebook);
    expect(restored?.startLine).toBeUndefined();
    expect(restored?.limit).toBeUndefined();
  });
});
