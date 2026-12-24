import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRecord } from "@/engine/session/append.ts";
import {
  appendArchiveState,
  archivedFromHeadTail,
  restampSessionArchive,
} from "@/engine/session/archive.ts";
import { LITE_READ_BYTES } from "@/engine/session/lite.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import { rewriteSession } from "@/engine/session/rewrite.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const ts = "2027-01-02T03:04:05.000Z";
let root: string;
let savedConfig: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-archive-"));
  savedConfig = process.env.OTHERSIDE_CONFIG_DIR;
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  if (savedConfig === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = savedConfig;
  removeScratch(root);
});

async function storedSession(): Promise<{ session: Session; path: string }> {
  const session = new Session(crypto.randomUUID(), root);
  await appendRecord(session, { type: "user_message", ts, content: "Fixture question" });
  return { session, path: sessionPathForCwd(root, session.id) };
}

function archivedIn(path: string): boolean {
  const text = readFileSync(path, "utf8");
  return archivedFromHeadTail({
    head: text.slice(0, LITE_READ_BYTES),
    tail: text.slice(-LITE_READ_BYTES),
  });
}

describe("session archive line", () => {
  test("the last archive line decides, and a session without one is not archived", async () => {
    const { session, path } = await storedSession();
    expect(archivedIn(path)).toBe(false);

    await appendArchiveState(path, session.id, true);
    expect(archivedIn(path)).toBe(true);

    await appendArchiveState(path, session.id, false);
    expect(archivedIn(path)).toBe(false);
  });

  test("survives a rewrite of the transcript", async () => {
    const { session, path } = await storedSession();
    await appendArchiveState(path, session.id, true);

    await rewriteSession(session);

    expect(readFileSync(path, "utf8")).toContain("Fixture question");
    expect(archivedIn(path)).toBe(true);
  });

  test("is put back within reach once the session grows past the listing windows", async () => {
    const { session, path } = await storedSession();
    const filler = `${JSON.stringify({ type: "filler", text: "x".repeat(1024) })}\n`.repeat(100);
    appendFileSync(path, filler);
    await appendArchiveState(path, session.id, true);
    appendFileSync(path, filler);
    expect(archivedIn(path)).toBe(false);

    await restampSessionArchive(path);

    expect(archivedIn(path)).toBe(true);
  });
});
