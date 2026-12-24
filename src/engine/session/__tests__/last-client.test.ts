import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendRecord } from "@/engine/session/append.ts";
import {
  forgetLastClientMark,
  lastClientFromHeadTail,
  lastClientLine,
  markLastClient,
  restampLastClient,
} from "@/engine/session/last-client.ts";
import { LITE_READ_BYTES } from "@/engine/session/lite.ts";
import { sessionPathForCwd } from "@/engine/session/paths.ts";
import { Session } from "@/engine/session/record/state.ts";
import { rewriteSession } from "@/engine/session/rewrite.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const ts = "2027-01-02T03:04:05.000Z";
const desktop = { client: "acp", clientName: "fixture-desktop" } as const;
let root: string;
const saved = process.env.OTHERSIDE_CONFIG_DIR;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-last-client-"));
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = saved;
  removeScratch(root);
});

async function storedSession(): Promise<{ session: Session; path: string }> {
  const session = new Session(crypto.randomUUID(), root);
  await appendRecord(session, { type: "user_message", ts, content: "Fixture question" });
  return { session, path: sessionPathForCwd(root, session.id) };
}

function lastClientIn(path: string) {
  const text = readFileSync(path, "utf8");
  return lastClientFromHeadTail({
    head: text.slice(0, LITE_READ_BYTES),
    tail: text.slice(-LITE_READ_BYTES),
  });
}

async function settled(session: Session): Promise<void> {
  await appendRecord(session, { type: "user_message", ts, content: "Settles the write queue" });
}

describe("session last client", () => {
  test("is null until a client marks the session, then the last mark decides", async () => {
    const { session, path } = await storedSession();
    expect(lastClientIn(path)).toBeNull();

    appendFileSync(path, `${lastClientLine(session.id, desktop)}\n`);
    expect(lastClientIn(path)).toEqual(desktop);

    markLastClient(session);
    await settled(session);
    expect(lastClientIn(path)).toEqual({ client: "terminal", clientName: null });
  });

  test("marks once per process until the session is let go", async () => {
    const { session, path } = await storedSession();
    markLastClient(session);
    markLastClient(session);
    await settled(session);
    expect(readFileSync(path, "utf8").match(/"type":"last-client"/g)).toHaveLength(1);

    forgetLastClientMark(session.id);
    markLastClient(session);
    await settled(session);
    expect(readFileSync(path, "utf8").match(/"type":"last-client"/g)).toHaveLength(2);
  });

  test("survives a rewrite of the transcript", async () => {
    const { session, path } = await storedSession();
    appendFileSync(path, `${lastClientLine(session.id, desktop)}\n`);

    await rewriteSession(session);

    expect(lastClientIn(path)).toEqual(desktop);
  });

  test("is put back within reach once the session grows past the listing windows", async () => {
    const { session, path } = await storedSession();
    const filler = `${JSON.stringify({ type: "filler", text: "x".repeat(1024) })}\n`.repeat(100);
    appendFileSync(path, filler);
    appendFileSync(path, `${lastClientLine(session.id, desktop)}\n`);
    appendFileSync(path, filler);
    expect(lastClientIn(path)).toBeNull();

    await restampLastClient(path);

    expect(lastClientIn(path)).toEqual(desktop);
  });
});
