import { describe, expect, it } from "bun:test";
import { INTERRUPT_MESSAGE } from "@/engine/queue/runtime/interruption-text.ts";
import { bashTurnText } from "@/engine/queue/turn/bash-input.ts";
import type { SessionRecord, UserMessageRecord } from "@/engine/session/record/index.ts";
import {
  findRewindCutIndex,
  producesUserTranscriptEntry,
} from "@/ui/transcript/records/entry-builders.ts";
import { sessionRecordsToTranscript } from "@/ui/transcript/records/from-records.ts";

const TS = "2026-01-01T00:00:00.000Z";

type UserFields = Omit<UserMessageRecord, "type" | "ts" | "content">;

function user(content: string, fields: UserFields = {}): UserMessageRecord {
  return { type: "user_message", ts: TS, content, ...fields };
}

function interruptionMarker(fields: UserFields = {}): UserMessageRecord {
  return user(INTERRUPT_MESSAGE, { isMeta: true, ...fields });
}

describe("the rewind cut", () => {
  it("counts back over the rows the screen shows, not the interrupt marker", () => {
    // A message delivered while a turn ran, then cut short: the marker is a
    // user record, but the screen shows it as a system row.
    const records: SessionRecord[] = [
      user("first turn"),
      user("pasted text the user takes back"),
      interruptionMarker(),
    ];
    expect(findRewindCutIndex(records, undefined, 1)).toBe(1);
  });

  it("skips task notices and rows that show nothing when counting back", () => {
    const records: SessionRecord[] = [
      user("keep me"),
      user("drop me"),
      user("<task-notification><status>completed</status></task-notification>"),
      user("   "),
    ];
    expect(findRewindCutIndex(records, undefined, 1)).toBe(1);
  });

  it("skips a model-only directive when counting visible user rows", () => {
    const records: SessionRecord[] = [
      user("keep me"),
      user("drop me"),
      user("Work until all checks pass", { isMeta: true, modelOnly: true }),
    ];
    expect(
      sessionRecordsToTranscript(records).filter((entry) => entry.kind === "user"),
    ).toHaveLength(2);
    expect(records.filter(producesUserTranscriptEntry)).toHaveLength(2);
    expect(findRewindCutIndex(records, undefined, 1)).toBe(1);
  });

  it("skips a bash-mode turn, which the screen shows as a command row", () => {
    const records: SessionRecord[] = [
      user("keep me"),
      user("drop me"),
      user(bashTurnText("ls", { stdout: "a.txt", stderr: "", exitCode: 0 })),
    ];
    expect(findRewindCutIndex(records, undefined, 1)).toBe(1);
  });

  it("counts a message that is only an image", () => {
    const records: SessionRecord[] = [
      user("keep me"),
      user("", { pastedImages: [{ id: 1, data: "aGk=", mediaType: "image/png" }] }),
      interruptionMarker(),
    ];
    expect(findRewindCutIndex(records, undefined, 1)).toBe(1);
  });

  it("cuts at the anchored record when the row carries one", () => {
    const records: SessionRecord[] = [
      user("a", { uuid: "u-a" }),
      user("b", { uuid: "u-b" }),
      interruptionMarker({ uuid: "u-int" }),
    ];
    expect(findRewindCutIndex(records, "u-b", 1)).toBe(1);
  });

  it("counts back when the anchor is not among the records", () => {
    const records: SessionRecord[] = [user("a"), user("b"), interruptionMarker()];
    expect(findRewindCutIndex(records, "gone", 1)).toBe(1);
  });

  it("leaves every record when there is nothing to drop", () => {
    const records: SessionRecord[] = [user("a"), interruptionMarker()];
    expect(findRewindCutIndex(records, undefined, 0)).toBe(records.length);
  });

  it("counts exactly the user rows the replayed transcript shows", () => {
    const records: SessionRecord[] = [
      user("typed"),
      interruptionMarker(),
      user("<task-notification><status>completed</status></task-notification>"),
      user(bashTurnText("ls", { stdout: "", stderr: "", exitCode: 0 })),
      user("   "),
      user("", { pastedImages: [{ id: 1, data: "aGk=", mediaType: "image/png" }] }),
      user("typed again"),
    ];
    const shown = sessionRecordsToTranscript(records).filter((entry) => entry.kind === "user");
    expect(records.filter(producesUserTranscriptEntry)).toHaveLength(shown.length);
  });
});
