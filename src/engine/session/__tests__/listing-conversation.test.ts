import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastClientLine } from "@/engine/session/last-client.ts";
import { listSessions, summarizeSession } from "@/engine/session/listing.ts";
import { LITE_READ_BYTES } from "@/engine/session/lite.ts";
import { sessionCwdFilterFor, sessionPathForCwd } from "@/engine/session/paths.ts";
import { goalSetMarker, type SessionRecord } from "@/engine/session/record/index.ts";
import { serializeRecord } from "@/engine/session/record/serializers.ts";
import { SessionChain } from "@/engine/session/record/state.ts";
import { customTitleLine } from "@/engine/session/title/store.ts";
import { removeScratch } from "@/kernel/std/testing/remove-scratch.ts";

const ts = "2027-01-02T03:04:05.000Z";
let root: string;
let cwd: string;
const saved = process.env.OTHERSIDE_CONFIG_DIR;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "session-listing-conversation-")));
  cwd = join(root, "workspace");
  mkdirSync(cwd);
  process.env.OTHERSIDE_CONFIG_DIR = join(root, "config");
});

afterEach(() => {
  if (saved === undefined) delete process.env.OTHERSIDE_CONFIG_DIR;
  else process.env.OTHERSIDE_CONFIG_DIR = saved;
  removeScratch(root);
});

const settings: SessionRecord = { type: "session_meta", ts, cwd: "", provider: "xai", model: "m" };
const notice: SessionRecord = { type: "attachment", ts, attachment: goalSetMarker("fixture") };
const question: SessionRecord = { type: "user_message", ts, content: "Fixture question" };

function storeSession(id: string, lines: (SessionRecord | string)[]): void {
  const chain = new SessionChain();
  const text = lines
    .map((line) =>
      typeof line === "string"
        ? line
        : serializeRecord({ ...line, ...(line.type === "session_meta" ? { cwd } : {}) }, chain, {
            sessionId: id,
            cwd,
          }),
    )
    .join("\n");
  const path = sessionPathForCwd(cwd, id);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, `${text}\n`);
}

/** A record line that alone fills more than the head window. */
function largeNotice(): SessionRecord {
  const text = "x".repeat(LITE_READ_BYTES + 1024);
  return { type: "attachment", ts, attachment: { type: "turn_notice", text, level: "notice" } };
}

async function listedIds(): Promise<string[]> {
  const page = await listSessions({ cwd, after: null, limit: 50 });
  return page.sessions.map((session) => session.stat.id);
}

const settingsOnly = "00000000-0000-4000-8000-000000000001";
const conversation = "00000000-0000-4000-8000-000000000002";
const titled = "00000000-0000-4000-8000-000000000003";
const lateQuestion = "00000000-0000-4000-8000-000000000004";

describe("listing stored sessions", () => {
  test("skips a session that holds no conversation turn", async () => {
    storeSession(settingsOnly, [
      settings,
      lastClientLine(settingsOnly, { client: "terminal", clientName: null }),
      notice,
    ]);
    storeSession(conversation, [settings, notice, question]);

    expect(await listedIds()).toEqual([conversation]);
    const row = {
      id: settingsOnly,
      path: sessionPathForCwd(cwd, settingsOnly),
      mtime: statSync(sessionPathForCwd(cwd, settingsOnly)).mtimeMs,
      sizeBytes: statSync(sessionPathForCwd(cwd, settingsOnly)).size,
      slugMatched: true,
    };
    const filter = await sessionCwdFilterFor(cwd);
    expect(
      await summarizeSession({ row, filter, buffer: Buffer.alloc(LITE_READ_BYTES) }),
    ).toBeUndefined();
  });

  test("lists a session the user named, though it holds no turn", async () => {
    storeSession(titled, [settings, customTitleLine(titled, "Named fixture")]);

    expect(await listedIds()).toEqual([titled]);
  });

  test("lists a session whose first question lies past the head window", async () => {
    storeSession(lateQuestion, [settings, largeNotice(), question]);
    expect(statSync(sessionPathForCwd(cwd, lateQuestion)).size).toBeGreaterThan(LITE_READ_BYTES);

    expect(await listedIds()).toEqual([lateQuestion]);
  });
});
