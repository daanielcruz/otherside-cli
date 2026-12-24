import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendRecord,
  appendRecords,
  appendUsageRecord,
  holdTranscriptUntilFirstTurn,
} from "@/engine/session/append.ts";
import { enqueueWrite } from "@/engine/session/infra.ts";
import { forgetLastClientMark, markLastClient } from "@/engine/session/last-client.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { loadSessionForResume } from "@/engine/session/reader.ts";
import { goalSetMarker, type SessionRecord } from "@/engine/session/record/index.ts";
import { Session } from "@/engine/session/record/state.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const ts = "2027-01-02T03:04:05.000Z";
let root: string;
const saved = process.env.OTHERSIDE_CONFIG_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-held-transcript-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = saved;
  removeScratch(root);
});

/** A session as startup opens it: its settings pending, its file not written yet. */
function newSession(): { session: Session; path: string } {
  const session = new Session(crypto.randomUUID(), root);
  session.pendingMeta = { type: "session_meta", ts, cwd: root, provider: "xai", model: "fixture" };
  holdTranscriptUntilFirstTurn(session);
  return { session, path: sessionPathForCwd(root, session.id) };
}

/** What a run writes before anyone sends a prompt. */
async function startupRecords(session: Session): Promise<void> {
  await appendRecord(session, { type: "attachment", ts, attachment: goalSetMarker("fixture") });
  markLastClient(session);
  await appendUsageRecord(session, {
    type: "usage",
    ts,
    provider: "xai",
    model: "fixture",
    session_id: session.id,
    request_count: 1,
    input_tokens: 1,
    output_tokens: 1,
    thought_tokens: 0,
    cache_creation_input_tokens: 0,
    cache_read_input_tokens: 0,
  });
}

function settled(path: string): Promise<void> {
  return enqueueWrite(path, async () => {});
}

function storedLines(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function kindOf(line: Record<string, unknown>): string {
  return [line.type, line.subtype].filter((part) => typeof part === "string").join("/");
}

const userMessage: SessionRecord = { type: "user_message", ts, content: "Fixture question" };

describe("a new session's transcript", () => {
  test("is not written while no conversation turn is recorded", async () => {
    const { session, path } = newSession();

    await startupRecords(session);
    await settled(path);

    expect(existsSync(path)).toBe(false);
    forgetLastClientMark(session.id);
  });

  test("starts with every held record, in order, when the first turn is written", async () => {
    const { session, path } = newSession();
    await startupRecords(session);

    await appendRecords(session, [userMessage]);
    await settled(path);

    const lines = storedLines(path);
    expect(lines.map(kindOf)).toEqual([
      "system/otherside-config",
      "attachment",
      "last-client",
      "system/otherside-usage",
      "user",
    ]);
    expect(lines[1]?.parentUuid).toBeNull();
    expect(lines[4]?.parentUuid).toBe(lines[1]?.uuid);
    const loaded = await loadSessionForResume(session.id, root);
    expect(loaded.records.map((record) => record.type)).toEqual([
      "session_meta",
      "attachment",
      "user_message",
    ]);
    forgetLastClientMark(session.id);
  });

  test("stays held when the first turn is refused, and is written with the next one", async () => {
    const { session, path } = newSession();
    await appendRecord(session, { type: "attachment", ts, attachment: goalSetMarker("fixture") });

    await appendRecords(session, [userMessage], { accept: () => false });
    expect(existsSync(path) ? readFileSync(path, "utf8") : "").toBe("");

    await appendRecords(session, [userMessage]);
    expect(storedLines(path).map(kindOf)).toEqual([
      "system/otherside-config",
      "attachment",
      "user",
    ]);
  });

  test("is written as before once the first turn is in", async () => {
    const { session, path } = newSession();
    await appendRecords(session, [userMessage]);

    await appendRecord(session, { type: "attachment", ts, attachment: goalSetMarker("later") });

    expect(storedLines(path).map(kindOf)).toEqual([
      "system/otherside-config",
      "user",
      "attachment",
    ]);
  });
});
